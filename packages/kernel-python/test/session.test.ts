import { describe, expect, it } from 'vitest';
import type { PyodideInterface } from 'pyodide';
import { createPythonKernel, pythonKernel, PythonSession } from '../src/index';
import { TOOLKIT_SOURCE } from '../src/toolkit';
import type { Field, Panel } from '../src/types';
import type { Statement } from '../src/session';

interface FakeProxy {
  readonly id: number;
  readonly payload: Record<string, unknown>;
  destroyed: boolean;
  destroy(): void;
}

type RawEvent = [string, number, string, number, unknown];

/**
 * Deterministic stand-in for Pyodide: it speaks the `lw_*` protocol of the
 * real toolkit (compile into statement tables, run one statement or a range,
 * report trace/flow/events/results/annotations/snapshot/failure) without
 * executing any Python. Tests configure the failure, exit and results from
 * the outside through the returned `state`.
 */
function makeFakePyodide() {
  let nextProxyId = 0;
  let stdoutWrite: ((b: Uint8Array) => number) | null = null;
  let stderrWrite: ((b: Uint8Array) => number) | null = null;
  let statements: Statement[] = [];
  const hits = new Map<number, number>();
  let events: RawEvent[] = [];
  let lines = 0;
  let failure: Record<string, unknown> | null = null;
  let beginCount = 0;
  let installs = 0;
  const calls: string[] = [];
  const namespaces: FakeProxy[] = [];
  const compiled: string[] = [];
  const runRangeArgs: number[] = [];
  const runOneArgs: number[] = [];

  const state = {
    /** Make the statement at this index raise on execution. */
    failAt: null as number | null,
    failError: 'ValueError: bad value',
    failText: 'Traceback (most recent call last):\n  lesson.py in <module>\nValueError: bad value',
    /** Make the statement at this index raise SystemExit. */
    exitAt: null as number | null,
    exitCode: 0,
    /** Report this syntax error from lw_check instead of compiling. */
    syntax: null as [number, string] | null,
    /** lw_results() rows. */
    resultPlan: [] as [number, string][],
    /** lw_annotations() rows. */
    annotations: [] as [string, string, string, boolean][],
    /** lw_fail_exc() frames and elision count. */
    failFrames: [] as { fn: string; line: number; locals: Record<string, unknown> }[],
    failFramesOmitted: 0,
    /** lw_events() call aggregates: [fn, count, self_ms, max_self_ms]. */
    callPlan: [] as [string, number, number, number][],
  };

  function splitStatements(src: string): Statement[] {
    const textLines = src.split('\n');
    const out: Statement[] = [];
    let current: Statement | null = null;
    for (let i = 0; i < textLines.length; i++) {
      const text = textLines[i] ?? '';
      if (text.trim() === '') {
        current = null;
        continue;
      }
      if (/^\s/.test(text) && current !== null) {
        current.text = `${current.text}\n${text}`;
        current.last = i + 1;
        continue;
      }
      current = { text, first: i + 1, last: i + 1 };
      out.push(current);
    }
    return out;
  }

  function write(text: string): void {
    stdoutWrite?.(new TextEncoder().encode(text));
  }

  /** A tiny `print(...)` model: literal arguments, optional `end=''`. */
  function printText(text: string): string | null {
    const match = /^print\(([\s\S]*)\)$/.exec(text.trim());
    if (match === null) return null;
    const raw = (match[1] ?? '').trim();
    const noNewline = /,\s*end\s*=\s*(''|"")\s*$/.test(raw);
    const body = raw.replace(/,\s*end\s*=\s*(''|"")\s*$/, '').trim();
    const literal = /^(['"])([\s\S]*)\1$/.exec(body);
    return `${literal === null ? body : (literal[2] ?? '')}${noNewline ? '' : '\n'}`;
  }

  function assignment(text: string): [string, string] | null {
    const match = /^([A-Za-z_]\w*)\s*=\s*(.+)$/.exec(text.trim());
    return match === null ? null : [match[1] ?? '', (match[2] ?? '').trim()];
  }

  function setVar(ns: FakeProxy, name: string, repr: string): void {
    const vars = (ns.payload.vars ??= {}) as Record<string, unknown>;
    const isString = /^['"]/.test(repr);
    const isInt = /^-?\d+$/.test(repr);
    const isList = repr.startsWith('[');
    vars[name] = {
      group: isList ? 'collection' : 'scalar',
      type: isString ? 'str' : isInt ? 'int' : isList ? 'list' : 'object',
      repr,
      size: isList ? (repr === '[]' ? 0 : repr.split(',').length) : null,
    };
  }

  function execute(ns: FakeProxy, index: number): string {
    const stmt = statements[index];
    if (stmt === undefined) return '0';
    hits.set(index, (hits.get(index) ?? 0) + 1);
    lines += 1;
    const text = stmt.text ?? '';
    const assigned = assignment(text);
    if (assigned !== null) setVar(ns, assigned[0], assigned[1]);
    events.push(['l', stmt.first, '<module>', 0,
      assigned === null ? [] : [[assigned[0], assigned[1], 1]]]);
    const printed = printText(text);
    if (printed !== null) write(printed);
    if (state.failAt === index) {
      failure = {
        error: state.failError,
        traceback: [['<module>', stmt.first]],
        text: state.failText,
        frames: state.failFrames,
        frames_omitted: state.failFramesOmitted,
      };
      return 'error';
    }
    if (state.exitAt === index) {
      failure = {
        error: null,
        traceback: [],
        text: '',
        exit: `exit(${state.exitCode})`,
      };
      return 'exit';
    }
    return '1';
  }

  function snapshot(ns: FakeProxy): Record<string, unknown> {
    return (ns.payload.vars as Record<string, unknown> | undefined) ?? {};
  }

  const py = {
    globals: {},
    toPy(obj: Record<string, unknown>): FakeProxy {
      const proxy: FakeProxy = {
        id: ++nextProxyId,
        payload: { ...obj },
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      if ('__name__' in obj) namespaces.push(proxy);
      return proxy;
    },
    setStdout(opts?: { write?: (b: Uint8Array) => number }) {
      stdoutWrite = opts?.write ?? null;
    },
    setStderr(opts?: { write?: (b: Uint8Array) => number }) {
      stderrWrite = opts?.write ?? null;
    },
    runPython(_code: string) {
      return undefined;
    },
    async runPythonAsync(code: string, opts?: { locals?: FakeProxy }): Promise<unknown> {
      if (code === TOOLKIT_SOURCE) {
        installs += 1;
        calls.push('<toolkit>');
        return undefined;
      }
      calls.push(code);
      const locals = opts?.locals?.payload;
      if (code === 'lw_check(src)') {
        return state.syntax === null ? null : JSON.stringify(state.syntax);
      }
      if (code === 'lw_compile(src)') {
        const src = String(locals?.src ?? '');
        compiled.push(src);
        statements = splitStatements(src);
        hits.clear();
        events = [];
        lines = 0;
        failure = null;
        return '1';
      }
      if (code === 'lw_begin()') {
        beginCount += 1;
        hits.clear();
        events = [];
        lines = 0;
        failure = null;
        return '1';
      }
      if (code === 'lw_split_json(src)') {
        return JSON.stringify(splitStatements(String(locals?.src ?? ''))
          .map((stmt) => [stmt.text, stmt.first, stmt.last, stmt.first]));
      }
      if (code === 'lw_events()') {
        return JSON.stringify({
          events, truncated: false, lines, elapsed_ms: 1, calls: state.callPlan,
        });
      }
      if (code === 'lw_trace()') {
        return JSON.stringify(statements.map((stmt, i) =>
          [stmt.first, i, hits.get(i) ?? 0, null]));
      }
      if (code === 'lw_flow()') {
        return JSON.stringify({
          hits: lines, overflow: false, data_truncated: false, loops: [], branches: [],
        });
      }
      if (code === 'lw_results()') return JSON.stringify(state.resultPlan);
      if (code === 'lw_annotations(ns)') return JSON.stringify(state.annotations);
      if (code === 'lw_snapshot(ns)') {
        const ns = locals?.ns as FakeProxy | undefined;
        return JSON.stringify(ns === undefined ? {} : snapshot(ns));
      }
      if (code === 'lw_fail_exc()') {
        return failure === null ? 'null' : JSON.stringify(failure);
      }
      const range = /^lw_run_range\(ns, (\d+)\)$/.exec(code);
      if (range !== null) {
        const ns = locals?.ns as FakeProxy;
        const from = Number(range[1]);
        runRangeArgs.push(from);
        for (let i = from; i < statements.length; i++) {
          const status = execute(ns, i);
          if (status !== '1') return status;
        }
        return 'done';
      }
      const one = /^lw_run_one\(ns, (\d+)\)$/.exec(code);
      if (one !== null) {
        const ns = locals?.ns as FakeProxy;
        const index = Number(one[1]);
        runOneArgs.push(index);
        return execute(ns, index);
      }
      throw new Error(`unexpected helper call: ${code}`);
    },
  } as unknown as PyodideInterface;

  return {
    py, state, calls, namespaces, compiled, runRangeArgs, runOneArgs,
    get beginCount() { return beginCount; },
    get installs() { return installs; },
    get stderrAttached() { return stderrWrite !== null; },
  };
}

function panelById(panels: Panel[], id: string): Panel | undefined {
  return panels.find((p) => p.id === id);
}

function consoleText(s: PythonSession): string {
  const panel = panelById(s.state(), 'py-console');
  return panel?.kind === 'console' ? panel.text : '';
}

function fieldsOf(s: PythonSession, id: string): Field[] {
  const panel = panelById(s.state(), id);
  return panel?.kind === 'fields' ? panel.fields : [];
}

function htmlOf(s: PythonSession, id: string): string {
  const panel = panelById(s.state(), id);
  return panel?.kind === 'html' ? panel.html : '';
}

describe('pythonKernel & createPythonKernel', () => {
  it('declares stepping, no breakpoints, and creates a Python kernel', () => {
    expect(pythonKernel.id).toBe('python');
    expect(pythonKernel.label).toBe('Python · Pyodide');
    expect(pythonKernel.editorSyntax).toBe('python');
    expect(pythonKernel.features).toEqual({ stepping: true, breakpoints: false });

    const custom = createPythonKernel();
    expect(custom.id).toBe('python');
    expect(custom.features).toEqual({ stepping: true, breakpoints: false });
  });
});

describe('PythonSession load', () => {
  it('omits line on engine-boot failure LoadResult', async () => {
    const session = new PythonSession(() => Promise.reject(new Error('pyodide.js 404')));
    const result = await session.load('print(1)\n');
    expect(result).toEqual({
      ok: false,
      message: 'failed to load the Python engine: pyodide.js 404',
    });
    expect('line' in result).toBe(false);
  });

  it('installs the helper once, checks, compiles, begins, splits and refreshes in order', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));

    const load = await session.load('x = 1\ny = 2\n');
    expect(load).toEqual({ ok: true, summary: 'loaded · 2 lines · 2 statements' });
    expect(fake.calls).toEqual([
      '<toolkit>',
      'lw_check(src)',
      'lw_compile(src)',
      'lw_begin()',
      'lw_split_json(src)',
      'lw_events()',
      'lw_trace()',
      'lw_flow()',
      'lw_results()',
      'lw_annotations(ns)',
      'lw_snapshot(ns)',
    ]);
    expect(fake.namespaces).toHaveLength(1);
    expect(fake.compiled).toEqual(['x = 1\ny = 2\n']);
    expect(fake.installs).toBe(1);

    // A second block on the same engine does not reinstall the helper.
    const other = new PythonSession(() => Promise.resolve(fake.py));
    await other.load('z = 3\n');
    expect(fake.installs).toBe(1);
    expect(fake.namespaces).toHaveLength(2);
  });

  it('reports a syntax error verbatim, without compiling or running', async () => {
    const fake = makeFakePyodide();
    fake.state.syntax = [2, 'SyntaxError: invalid syntax'];
    const session = new PythonSession(() => Promise.resolve(fake.py));

    const load = await session.load('x = 1\ny =\n');
    expect(load).toEqual({ ok: false, line: 2, message: 'SyntaxError: invalid syntax' });
    expect(fake.compiled).toHaveLength(0);
    expect(fake.runRangeArgs).toHaveLength(0);
    expect(consoleText(session)).toBe('');
    expect(session.state()).toHaveLength(1); // console only
  });

  it('handles an empty source: zero statements, a finished run and no step', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));
    const load = await session.load('');
    expect(load).toEqual({ ok: true, summary: 'loaded · 0 lines · 0 statements' });

    await expect(session.run()).resolves.toEqual({ finished: true, steps: 0 });
    await expect(session.step()).resolves.toEqual({
      ran: false,
      result: { finished: true, steps: 0 },
    });
    expect(consoleText(session)).toBe('');
    expect(fieldsOf(session, 'py-vars')).toHaveLength(0);
  });
});

describe('PythonSession run', () => {
  it('runs every statement as one range job and reports the executed count', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('x = 1\ny = 2\nprint("hi")\n');

    const result = await session.run();
    expect(result).toEqual({ finished: true, steps: 3 });
    expect(fake.runRangeArgs).toEqual([0]);
    expect(consoleText(session)).toBe('hi\n');
    expect(fieldsOf(session, 'py-vars').some((f) => f.key === 'x' && f.value === '1')).toBe(true);
    expect(htmlOf(session, 'py-events')).toContain('data-kind="line"');
    expect(fieldsOf(session, 'py-progress').map((f) => f.key)).toContain('lines');
  });

  it('re-runs a finished block from scratch: cursor 0, fresh events, lw_begin', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('a = 1\nb = 2\n');
    await session.run();
    expect(fake.beginCount).toBe(1); // load's begin only

    const again = await session.run();
    expect(again).toEqual({ finished: true, steps: 2 });
    expect(fake.runRangeArgs).toEqual([0, 0]);
    expect(fake.beginCount).toBe(2);
    expect(fieldsOf(session, 'py-progress').find((f) => f.key === 'lines')?.value).toBe('2');
    expect(fake.compiled).toEqual(['a = 1\nb = 2\n']);
  });

  it('continues a paused block from its cursor and keeps the collected events', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('a = 1\nb = 2\nc = 3\n');

    await session.step();
    await session.step();
    const rest = await session.run();
    expect(rest).toEqual({ finished: true, steps: 1 });
    expect(fake.runRangeArgs).toEqual([2]);
    expect(fake.runOneArgs).toEqual([0, 1]);
    expect(fieldsOf(session, 'py-progress').find((f) => f.key === 'lines')?.value).toBe('3');
  });

  it('reports a program error from lw_fail_exc, not as a JS exception', async () => {
    const fake = makeFakePyodide();
    fake.state.failAt = 1;
    fake.state.failError = 'KeyError: 7';
    fake.state.failText = 'Traceback (most recent call last):\n  lesson.py in <module>\nKeyError: 7';
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('a = 1\nb = [][0]\nc = 3\n');

    const result = await session.run();
    expect(result).toEqual({ finished: false, steps: 2, error: 'KeyError: 7' });
    expect(consoleText(session)).toContain('Traceback (most recent call last):');
    expect(consoleText(session).trimEnd().endsWith('KeyError: 7')).toBe(true);
    expect(panelById(session.state(), 'py-traceback')?.kind).toBe('listing');
    expect(panelById(session.state(), 'py-traceback')?.tip).toBe('KeyError: 7');
    expect(htmlOf(session, 'py-trace')).toContain('py-failed');
    expect(fieldsOf(session, 'py-progress').find((f) => f.key === 'statements')?.value).toBe('2/3');

    // The finished block is now terminal for step(), and Run starts over.
    await expect(session.step()).resolves.toEqual({
      ran: false,
      result: { finished: false, steps: 0, error: 'KeyError: 7' },
    });
    fake.state.failAt = null;
    const rerun = await session.run();
    expect(rerun).toEqual({ finished: true, steps: 3 });
    expect(panelById(session.state(), 'py-traceback')).toBeUndefined();
  });

  it('treats ExecutionBudget as an error with no traceback text', async () => {
    const fake = makeFakePyodide();
    fake.state.failAt = 0;
    fake.state.failError = 'ExecutionBudget: stopped after 50 executed lines — the block may not terminate';
    fake.state.failText = '';
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('total = 0\nfor i in range(1000):\n    total += i\n');

    const result = await session.run();
    expect(result).toEqual({
      finished: false,
      steps: 1,
      error: 'ExecutionBudget: stopped after 50 executed lines — the block may not terminate',
    });
    expect(consoleText(session)).toBe('');
    const budget = fieldsOf(session, 'py-progress').find((f) => f.key === 'budget');
    expect(budget).toMatchObject({ value: 'stopped', changed: true });
  });

  it('finishes cleanly on SystemExit and reports its code as exit', async () => {
    const fake = makeFakePyodide();
    fake.state.exitAt = 2;
    fake.state.exitCode = 0;
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('x = 1\nprint("start")\nraise SystemExit(0)\nprint("unreachable")\n');

    const result = await session.run();
    expect(result).toEqual({ finished: true, steps: 3, exit: 'exit(0)' });
    expect(consoleText(session)).toBe('start\n');
    expect(panelById(session.state(), 'py-traceback')).toBeUndefined();
    expect(panelById(session.state(), 'py-locals')).toBeUndefined();
    expect(session.state().map((p) => p.id)).toEqual(
      expect.arrayContaining(['py-events', 'py-trace', 'py-vars', 'py-console']),
    );
    await expect(session.step()).resolves.toEqual({
      ran: false,
      result: { finished: true, steps: 0, exit: 'exit(0)' },
    });
    fake.state.exitAt = null;
    await expect(session.run()).resolves.toEqual({ finished: true, steps: 4 });
    expect(fake.runRangeArgs).toEqual([0, 0]);

    const code3 = makeFakePyodide();
    code3.state.exitAt = 0;
    code3.state.exitCode = 3;
    const other = new PythonSession(() => Promise.resolve(code3.py));
    await other.load('raise SystemExit(3)\n');
    await expect(other.run()).resolves.toEqual({
      finished: true, steps: 1, exit: 'exit(3)',
    });
  });

  it('recompiles the source when another session loaded a different block', async () => {
    const fake = makeFakePyodide();
    const first = new PythonSession(() => Promise.resolve(fake.py));
    const second = new PythonSession(() => Promise.resolve(fake.py));
    await first.load('a = 1\n');
    await second.load('b = 2\n');
    fake.runRangeArgs.length = 0;

    const result = await first.run();
    expect(result).toEqual({ finished: true, steps: 1 });
    expect(fake.compiled).toEqual(['a = 1\n', 'b = 2\n', 'a = 1\n']);
    expect(fake.runRangeArgs).toEqual([0]);
  });
});

describe('PythonSession step', () => {
  it('executes one statement and reports the next line as pausedAt', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('x = 1\ny = x + 1\nprint(y)\n');

    await expect(session.step()).resolves.toEqual({
      ran: true,
      result: { finished: false, steps: 1, pausedAt: 2 },
    });
    expect(fake.runOneArgs).toEqual([0]);
    expect(fieldsOf(session, 'py-progress').find((f) => f.key === 'statements')?.value).toBe('1/3');

    await expect(session.step()).resolves.toEqual({
      ran: true,
      result: { finished: false, steps: 1, pausedAt: 3 },
    });
    const last = await session.step();
    expect(last).toEqual({ ran: true, result: { finished: true, steps: 1 } });
    expect(fake.runOneArgs).toEqual([0, 1, 2]);
    expect(fieldsOf(session, 'py-progress').find((f) => f.key === 'statements')?.value).toBe('3/3');

    await expect(session.step()).resolves.toEqual({
      ran: false,
      result: { finished: true, steps: 0 },
    });
  });

  it('reports a missing load and a failed stop without running', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await expect(session.step()).resolves.toEqual({
      ran: false,
      result: { finished: false, steps: 0, error: 'nothing is loaded — press Run first' },
    });

    fake.state.failAt = 1;
    await session.load('a = 1\nb = 2\n');
    await session.step();
    const failed = await session.step();
    expect(failed).toEqual({
      ran: true,
      result: { finished: true, steps: 1, error: 'ValueError: bad value' },
    });
    expect(fake.runOneArgs).toEqual([0, 1]);
    await expect(session.step()).resolves.toEqual({
      ran: false,
      result: { finished: false, steps: 0, error: 'ValueError: bad value' },
    });
  });

  it('ends on SystemExit with exit and without error', async () => {
    const fake = makeFakePyodide();
    fake.state.exitAt = 0;
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('raise SystemExit(0)\n');
    await expect(session.step()).resolves.toEqual({
      ran: true,
      result: { finished: true, steps: 1, exit: 'exit(0)' },
    });
  });

  it('begins the engine again after reset(), then re-runs in a fresh namespace', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('x = 1\n');
    await session.run();
    expect(fake.beginCount).toBe(1);

    session.reset();
    expect(fake.namespaces[0]?.destroyed).toBe(true);
    expect(consoleText(session)).toBe('');
    expect(fieldsOf(session, 'py-vars')).toHaveLength(0);

    await session.run();
    expect(fake.beginCount).toBe(2);
    expect(fake.namespaces).toHaveLength(2);
    expect(fake.namespaces[1]?.destroyed).toBe(false);
    expect(consoleText(session)).toBe('');
  });
});

describe('PythonSession resume', () => {
  it('keeps the namespace and shows only the new block output', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));
    const first = await session.load('x = 41\nprint("first")\n');
    expect(first).toEqual({ ok: true, summary: 'loaded · 2 lines · 2 statements' });
    await session.run();
    expect(consoleText(session)).toBe('first\n');

    const second = await session.resume('print("second")\n');
    expect(second).toEqual({ ok: true, summary: 'resumed · 1 lines · 1 statements' });
    await session.run();
    expect(consoleText(session)).toBe('second\n');
    expect(fieldsOf(session, 'py-vars').some((f) => f.key === 'x' && f.value === '41')).toBe(true);
    expect(fake.namespaces).toHaveLength(1);
  });

  it('clears the block view on a failed resume but keeps the namespace', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('x = 41\nprint("first")\n');
    await session.run();
    expect(consoleText(session)).toBe('first\n');

    fake.state.syntax = [1, 'SyntaxError: invalid syntax'];
    const bad = await session.resume('y =\n');
    expect(bad).toEqual({ ok: false, line: 1, message: 'SyntaxError: invalid syntax' });
    expect(consoleText(session)).toBe('');
    expect(fieldsOf(session, 'py-vars')).toHaveLength(0);
    expect(panelById(session.state(), 'py-events')).toBeUndefined();

    fake.state.syntax = null;
    const good = await session.resume('print("back")\n');
    expect(good.ok).toBe(true);
    await session.run();
    expect(consoleText(session)).toBe('back\n');
    expect(fieldsOf(session, 'py-vars').some((f) => f.key === 'x' && f.value === '41')).toBe(true);
    expect(fake.namespaces).toHaveLength(1);
  });
});

describe('PythonSession panels', () => {
  it('marks only the timeline and coverage html panels as inspector-only', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('x = 1\n');
    await session.run();

    const events = panelById(session.state(), 'py-events');
    const trace = panelById(session.state(), 'py-trace');
    expect(events).toMatchObject({
      kind: 'html', id: 'py-events', title: 'Execution · lines + data', inline: false,
    });
    expect(trace).toMatchObject({
      kind: 'html', id: 'py-trace', title: 'Lines · hit counts', inline: false,
    });
    expect(htmlOf(session, 'py-events')).toContain('class="py-trace py-events"');
    expect(htmlOf(session, 'py-trace')).toContain('data-hits="1"');
  });

  it('shows expression results, annotations and every failure frame', async () => {
    const fake = makeFakePyodide();
    fake.state.resultPlan = [[2, '7']];
    fake.state.annotations = [['x', 'int', 'str', false]];
    fake.state.failAt = 2;
    fake.state.failError = 'TypeError: nope';
    fake.state.failText = 'Traceback (most recent call last):\nTypeError: nope';
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('x = 1\ny = 2\nboom = x / 0\n');
    await session.run();

    const results = fieldsOf(session, 'py-results');
    expect(results).toEqual([
      expect.objectContaining({ key: 'line 2', value: '7', sub: 'expression statement value' }),
    ]);
    const annotations = fieldsOf(session, 'py-annotations');
    expect(annotations[0]).toMatchObject({ key: 'x', value: 'int → str', changed: true });

    // lw_fail_exc's frames and elision count reach the Locals panel.
    const frameFake = makeFakePyodide();
    frameFake.state.failAt = 0;
    frameFake.state.failError = 'ZeroDivisionError: division by zero';
    frameFake.state.failText = '';
    frameFake.state.failFrames = [
      { fn: '<module>', line: 2, locals: {
        x: { group: 'scalar', type: 'int', repr: '1', size: null },
      } },
      { fn: 'f', line: 1, locals: {
        n: { group: 'scalar', type: 'int', repr: '0', size: null },
      } },
    ];
    frameFake.state.failFramesOmitted = 2;
    frameFake.state.callPlan = [['fib', 3, 2, 1]];
    const second = new PythonSession(() => Promise.resolve(frameFake.py));
    await second.load('def f(n):\n    return 1 / n\nf(0)\n');
    await second.run();
    const locals = fieldsOf(second, 'py-locals');
    expect(locals.map((f) => f.key)).toEqual(expect.arrayContaining(['<module>() · line 2', 'f() · line 1']));
    expect(locals.some((f) => f.key === '… 2 more frames')).toBe(true);

    const progress = fieldsOf(second, 'py-progress');
    expect(progress.find((f) => f.key === 'calls')?.value).toBe('3');
  });

  it('captures stdout/stderr writes verbatim and isolates sessions', async () => {
    const fake = makeFakePyodide();
    const first = new PythonSession(() => Promise.resolve(fake.py));
    const second = new PythonSession(() => Promise.resolve(fake.py));
    await first.load('print("tail", end="")\n');
    await first.run();
    expect(consoleText(first)).toBe('tail');

    await second.load('print("second")\n');
    await second.run();
    expect(consoleText(second)).toBe('second\n');
    expect(consoleText(first)).toBe('tail');
    expect(fake.stderrAttached).toBe(false); // flushed and detached at run end
  });

  it('dispose() drops the source and namespace, and run() then has nothing to run', async () => {
    const fake = makeFakePyodide();
    const session = new PythonSession(() => Promise.resolve(fake.py));
    await session.load('x = 1\n');
    await session.run();
    session.dispose();
    expect(fake.namespaces[0]?.destroyed).toBe(true);
    await expect(session.run()).resolves.toEqual({
      finished: false,
      steps: 0,
      error: 'nothing is loaded — press Run first',
    });
  });
});
