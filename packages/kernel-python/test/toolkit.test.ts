// The Python helper, executed by a host CPython.
//
// `src/toolkit.py` is what the session installs into Pyodide. Quoting its
// source proves nothing, so when a host `python3` (3.12+) exists this file
// loads the real file, calls the same `lw_*` entry points the session calls,
// and asserts what a run leaves behind: the trace table, the post-line value
// snapshots, the call/return/yield/resume stream, the budgets and the
// failure story.
//
// Every scenario can run against either backend: `sys.monitoring`, or the
// `sys.settrace` fallback forced by clearing `tk_ns['_MON']`. The parity
// test asserts the two produce the same events for the same program.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TOOLKIT_SOURCE } from '../src/toolkit';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOLKIT = resolve(HERE, '../src/toolkit.py');

type Backend = 'monitoring' | 'settrace';

interface EventData {
  events: unknown[][];
  truncated: boolean;
  lines: number;
  elapsed_ms: number;
  calls: [string, number, number, number][];
}

interface Flow {
  hits: number;
  overflow: boolean;
  data_truncated: boolean;
  loops: [number, number][];
  branches: [number, [number, number]][];
}

type Trace = [number, number, number, Record<string, boolean | number | string>];

interface VarInfo {
  group: string;
  type: string;
  repr: string;
  size: number | null;
  id?: string;
  shared?: string;
}

interface Failure {
  error: string | null;
  traceback: [string, number][];
  text: string;
  frames: { fn: string; line: number; locals: Record<string, VarInfo> }[];
  frames_omitted: number;
  exit: string | null;
}

interface Scenario {
  check: [number, string] | null;
  status: string | null;
  mode?: string;
  trace?: Trace[];
  flow?: Flow;
  events?: EventData;
  results?: [number, string][];
  snapshot?: Record<string, VarInfo>;
  annotations?: [string, string, string, boolean][];
  failure?: Failure;
  split?: [string, number, number, number][];
  steps?: string[];
}

/**
 * A driver script: loads the helper, defines `run(src, watch)`, and then
 * executes the scenario written by the test. The scenario prints exactly one
 * JSON document on its last line.
 */
function drive(body: string, backend: Backend = 'monitoring'): string {
  const script = `
import json, sys
tk_ns = {'__name__': 'didact_tk'}
exec(compile(open(${JSON.stringify(TOOLKIT)}, encoding='utf-8').read(), 'toolkit.py', 'exec'), tk_ns)
${backend === 'settrace' ? "tk_ns['_MON'] = None" : ''}

def ok(value):
    return json.loads(value)

def run(src, watch=True):
    bad = tk_ns['lw_check'](src)
    if bad is not None:
        return {'check': ok(bad), 'status': None}
    tk_ns['lw_compile'](src)
    ns = {'__name__': '__main__'}
    status = tk_ns['lw_run_range'](ns, 0, watch)
    return {
        'check': None,
        'status': status,
        'mode': tk_ns['lw_mode'](),
        'trace': ok(tk_ns['lw_trace']()),
        'flow': ok(tk_ns['lw_flow']()),
        'events': ok(tk_ns['lw_events']()),
        'results': ok(tk_ns['lw_results']()),
        'snapshot': ok(tk_ns['lw_snapshot'](ns)),
        'annotations': ok(tk_ns['lw_annotations'](ns)),
        'failure': ok(tk_ns['lw_fail_exc']()),
        'split': ok(tk_ns['lw_split_json'](src)),
    }

${body}
`;
  const out = spawnSync('python3', ['-c', script], { encoding: 'utf8', timeout: 20000 });
  if (out.error !== undefined) throw out.error;
  if (out.status !== 0) {
    throw new Error(`python exited ${String(out.status)}: ${out.stderr}\n${out.stdout}`);
  }
  return out.stdout;
}

function doc<T>(body: string, backend: Backend = 'monitoring'): T {
  const lines = drive(body, backend).trim().split('\n');
  return JSON.parse(lines[lines.length - 1] ?? '') as T;
}

function run(src: string, backend: Backend = 'monitoring'): Scenario {
  return doc<Scenario>(`print(json.dumps(run(${JSON.stringify(src)})))`, backend);
}

function kinds(scenario: Scenario, ...kinds: string[]): unknown[][] {
  return (scenario.events?.events ?? []).filter((event) => kinds.includes(String(event[0])));
}

function lineData(scenario: Scenario, line: number): unknown[][] {
  return kinds(scenario, 'l')
    .filter((event) => event[1] === line)
    .map((event) => event[4] as unknown[][]);
}

const probe = spawnSync(
  'python3',
  ['-c', 'import sys; print(sys.version_info >= (3, 12) and hasattr(sys, "monitoring"))'],
  { encoding: 'utf8' },
);
const host = probe.status === 0 && probe.stdout.trim() === 'True';

describe.skipIf(!host)('toolkit.py under host CPython', () => {
  it('reports the post-line value, never the pre-line one', () => {
    const d = run('x = 1\nx = x + 1\ny = x\n');
    expect(d.status).toBe('done');
    expect(d.events?.events).toEqual([
      ['l', 1, '<module>', 0, [['x', '1']]],
      ['l', 2, '<module>', 0, [['x', '2', 1]]],
      ['l', 3, '<module>', 0, [['y', '2'], ['x', '2']]],
    ]);
    expect(d.snapshot).toMatchObject({ x: { repr: '2' }, y: { repr: '2' } });
  });

  it('flushes a final assignment at module return', () => {
    const d = run('x = 10\n');
    expect(kinds(d, 'l')).toEqual([['l', 1, '<module>', 0, [['x', '10']]]]);
  });

  it('reports the loop variable after each iteration', () => {
    const d = run('for n in range(3):\n    y = n\n');
    expect(lineData(d, 1)).toEqual([
      [['n', '0']],
      [['n', '1', 1]],
      [['n', '2', 1]],
      [['n', '2']],
    ]);
    expect(lineData(d, 2)).toEqual([
      [['y', '0'], ['n', '0']],
      [['y', '1', 1], ['n', '1']],
      [['y', '2', 1], ['n', '2']],
    ]);
  });

  it('reports list append results and flags changed chips', () => {
    const d = run('xs = []\nfor i in range(3):\n    xs.append(i)\n');
    expect(lineData(d, 3)).toEqual([
      [['xs', '[0]', 1], ['i', '0']],
      [['xs', '[0, 1]', 1], ['i', '1']],
      [['xs', '[0, 1, 2]', 1], ['i', '2']],
    ]);
    expect(d.snapshot?.xs).toMatchObject({ group: 'collection', repr: '[0, 1, 2]', size: 3 });
  });

  it('builds the trace table with statement numbers, hits and flow roles', () => {
    const d = run('import math\ntotal = 0\nfor n in range(2):\n    total += n\nanswer = total\n');
    expect(d.trace).toEqual([
      [1, 1, 1, { end: 1, outer: true }],
      [2, 2, 1, { end: 2, outer: true }],
      [3, 3, 3, { end: 4, head: true, loop: 3, outer: true }],
      [4, 3, 2, { loop: 3, tail: true }],
      [5, 4, 1, { end: 5, outer: true }],
    ]);
    expect(d.flow).toEqual({
      hits: 8,
      overflow: false,
      data_truncated: false,
      loops: [[3, 2]],
      branches: [],
    });
  });

  it('counts lesson function bodies and ignores library code', () => {
    const d = run('def f(n):\n    return n * 2\n\nx = f(3)\ny = len([x])\n');
    expect(d.trace).toEqual([
      [1, 1, 1, { end: 2, name: 'f', outer: true }],
      [2, 1, 1, {}],
      [4, 2, 1, { end: 4, outer: true }],
      [5, 3, 1, { end: 5, outer: true }],
    ]);
    expect(d.flow?.hits).toBe(4);
  });

  it('records call, return, yield and resume rows', () => {
    const d = run('def g():\n    yield 1\n    yield 2\n\nfor v in g():\n    pass\n');
    expect(kinds(d, 'c', 'y', 's', 'r')).toEqual([
      ['c', 5, 'g', 1, []],
      ['y', 2, 'g', 1, '1'],
      ['s', 2, 'g', 1],
      ['y', 3, 'g', 1, '2'],
      ['s', 3, 'g', 1],
      ['r', 3, 'g', 1, 'None'],
    ]);
    expect(d.events?.calls).toHaveLength(1);
    expect(d.events?.calls[0]?.[0]).toBe('g');
    expect(d.events?.calls[0]?.[1]).toBe(1);
    const selfMs = d.events?.calls[0]?.[2] ?? -1;
    const maxMs = d.events?.calls[0]?.[3] ?? -1;
    expect(selfMs).toBeGreaterThanOrEqual(0);
    expect(maxMs).toBeGreaterThanOrEqual(0);
    expect(maxMs).toBeLessThanOrEqual(selfMs + 0.001);
  });

  it('reports recursive calls with exact depths and one aggregate', () => {
    const d = run('def fact(n):\n    if n <= 1:\n        return 1\n    return n * fact(n - 1)\n\nfact(3)\n');
    expect(kinds(d, 'c', 'r')).toEqual([
      ['c', 6, 'fact', 1, [['n', '3']]],
      ['c', 4, 'fact', 2, [['n', '2']]],
      ['c', 4, 'fact', 3, [['n', '1']]],
      ['r', 3, 'fact', 3, '1'],
      ['r', 4, 'fact', 2, '2'],
      ['r', 4, 'fact', 1, '6'],
    ]);
    expect(d.events?.calls.map((call) => [call[0], call[1]])).toEqual([['fact', 3]]);
  });

  it('does not turn a class body into a call', () => {
    const d = run('class K:\n    z = 1\n\nk = K()\n');
    expect(kinds(d, 'c')).toEqual([]);
    expect(d.events?.calls).toEqual([]);
    expect(kinds(d, 'l')).toContainEqual(['l', 1, 'K', 1, []]);
    expect(kinds(d, 'l')).toContainEqual(['l', 2, 'K', 1, [['z', '1']]]);
  });

  it('traces lambdas and comprehensions without synthetic call rows', () => {
    const d = run('f = lambda n: n + 1\ny = f(2)\nz = [\n    i * 2\n    for i in range(3)\n]\n');
    expect(kinds(d, 'l')).toContainEqual(['l', 1, '<lambda>', 1, [['n', '2']]]);
    expect(kinds(d, 'c', 'r', 'y', 's').filter((event) => String(event[2]).startsWith('<'))).toEqual([]);
    expect(lineData(d, 5)).toEqual([
      [],
      [['i', '0']],
      [['i', '1', 1]],
      [['i', '2', 1]],
      [['i', '2']],
    ]);
    expect(d.snapshot?.z).toMatchObject({ group: 'collection', repr: '[0, 2, 4]' });
  });

  it('keeps depth and timing through a caught exception and records no e row', () => {
    const d = run(
      'def boom(x):\n    return 1 / x\n\ndef catch():\n    try:\n        return boom(0)\n' +
        "    except ZeroDivisionError:\n        return 'caught'\n\nanswer = catch()\n",
    );
    expect(d.status).toBe('done');
    expect(d.failure?.error).toBeNull();
    expect(kinds(d, 'c', 'r', 'e')).toEqual([
      ['c', 10, 'catch', 1, []],
      ['c', 6, 'boom', 2, [['x', '0']]],
      ['r', 8, 'catch', 1, "'caught'"],
    ]);
    expect(d.events?.calls.map((call) => [call[0], call[1]])).toEqual([
      ['boom', 1],
      ['catch', 1],
    ]);
    expect(kinds(d, 'e')).toEqual([]);
    expect(lineData(d, 10)).toEqual([[['answer', "'caught'"]]]);
  });

  it('records the uncaught exception with lesson frames, locals and one e row', () => {
    const d = run('def boom(x):\n    q = x\n    return 1 / x\n\nboom(0)\n');
    expect(d.status).toBe('error');
    expect(d.failure?.error).toBe('ZeroDivisionError: division by zero');
    expect(d.failure?.traceback).toEqual([
      ['<module>', 5],
      ['boom', 3],
    ]);
    expect(d.failure?.frames.map((frame) => [frame.fn, frame.line])).toEqual([
      ['<module>', 5],
      ['boom', 3],
    ]);
    expect(d.failure?.frames[1]?.locals).toMatchObject({
      q: { type: 'int', repr: '0' },
      x: { type: 'int', repr: '0' },
    });
    expect(d.failure?.text).toContain('Traceback (most recent call last):');
    expect(d.failure?.text).toContain('ZeroDivisionError: division by zero');
    expect(kinds(d, 'e')).toEqual([['e', 3, 'boom', 1, 'ZeroDivisionError: division by zero']]);
    expect(kinds(d, 'r').at(-1)?.[2]).not.toBe('boom');
  });

  it('caps RecursionError frames to the outermost 10 and innermost 20', () => {
    const d = run('def r(n):\n    return r(n + 1)\n\nr(0)\n');
    expect(d.status).toBe('error');
    expect(d.failure?.error).toBe('RecursionError: maximum recursion depth exceeded');
    expect(d.failure?.frames).toHaveLength(30);
    expect(d.failure?.frames[0]?.fn).toBe('<module>');
    expect(d.failure?.frames.at(-1)?.fn).toBe('r');
    expect(d.failure?.frames.at(-1)?.locals.n?.repr).toBeDefined();
    expect(d.failure?.frames_omitted).toBeGreaterThan(0);
    expect(d.failure?.traceback).toHaveLength(30);
  });

  it('survives normal, raising and recursive user __repr__', () => {
    const normal = run("class C:\n    def __repr__(self):\n        return 'C'\nc = C()\ny = 1\n");
    expect(kinds(normal, 'l')).toContainEqual(['l', 4, '<module>', 0, [['c', 'C']]]);
    expect(normal.snapshot?.c?.repr).toBe('C');

    const raising = run(
      "class C:\n    def __repr__(self):\n        raise RuntimeError('no')\nc = C()\ny = 1\n",
    );
    expect(raising.status).toBe('done');
    expect(kinds(raising, 'l')).toContainEqual([
      'l',
      4,
      '<module>',
      0,
      [['c', '<unrepresentable>']],
    ]);
    expect(raising.snapshot?.c?.repr).toBe('<unrepresentable>');

    const recursive = run(
      'class C:\n    def __repr__(self):\n        return repr(self)\nc = C()\ny = 1\n',
    );
    expect(recursive.status).toBe('done');
    expect(kinds(recursive, 'l')).toContainEqual([
      'l',
      4,
      '<module>',
      0,
      [['c', '<unrepresentable>']],
    ]);
    expect(kinds(recursive, 'l').filter((event) => event[2] === '__repr__')).toEqual([]);
  });

  it('detects an in-place mutation past the 60-character display width', () => {
    const d = run('xs = list(range(40))\nxs.append(99)\ny = 1\n');
    const first = lineData(d, 1)[0]?.[0] as [string, string];
    const second = lineData(d, 2)[0]?.[0] as [string, string, number];
    expect(first[0]).toBe('xs');
    expect(first[1].endsWith('…')).toBe(true);
    expect(first[1]).toHaveLength(60);
    expect(second[0]).toBe('xs');
    expect(second[1]).toBe(first[1]);
    expect(second[2]).toBe(1);
    expect(d.snapshot?.xs?.repr).toContain('99');
    expect(d.snapshot?.xs?.size).toBe(41);
  });

  it('stops recording data events at DATA_EVENTS while still counting lines', () => {
    const d = doc<Scenario>(`
tk_ns['DATA_EVENTS'] = 5
print(json.dumps(run("s = 0\\nfor i in range(20):\\n    s += i\\n")))
`);
    expect(d.status).toBe('done');
    expect(d.events?.events).toHaveLength(5);
    expect(d.events?.truncated).toBe(true);
    expect(d.events?.lines).toBe(42);
    expect(d.flow?.hits).toBe(42);
    expect(d.trace).toContainEqual([2, 2, 21, { end: 3, head: true, loop: 2, outer: true }]);
  });

  it('stops value recording at DATA_CHARS', () => {
    const d = doc<Scenario>(`
tk_ns['DATA_CHARS'] = 20
print(json.dumps(run("x = 'a' * 100\\ny = 1\\n")))
`);
    expect(d.status).toBe('done');
    expect(d.events?.events).toEqual([]);
    expect(d.events?.truncated).toBe(true);
    expect(d.events?.lines).toBe(2);
  });

  it(
    'aborts while True at the 2,000,000 line budget with a base exception',
    () => {
      const d = run('while True:\n    pass\n');
      expect(d.status).toBe('error');
      expect(d.failure?.error).toBe(
        'ExecutionBudget: stopped after 2,000,000 executed lines — the block may not terminate',
      );
      expect(d.failure?.traceback).toEqual([]);
      expect(d.failure?.text).toBe('');
      expect(d.events?.lines).toBe(2_000_000);
      expect(d.flow?.hits).toBe(2_000_000);
      expect(d.flow?.overflow).toBe(true);
      expect(d.events?.truncated).toBe(true);
      expect(d.events?.elapsed_ms).toBeLessThan(20_000);
      expect(kinds(d, 'e')).toEqual([]);
    },
    30_000,
  );

  it('keeps aborting when a bare except swallows the first POISON', () => {
    const src = 'while True:\n    try:\n        pass\n    except:\n        pass\n';
    for (const backend of ['monitoring', 'settrace'] as const) {
      const d = doc<Scenario>(
        `tk_ns['EXEC_LIMIT'] = 5000\nprint(json.dumps(run(${JSON.stringify(src)})))`,
        backend,
      );
      expect(d.mode).toBe(backend);
      expect(d.status).toBe('error');
      expect(d.failure?.error).toBe(
        'ExecutionBudget: stopped after 5,000 executed lines — the block may not terminate',
      );
      expect(d.events?.lines).toBe(5000);
      expect(d.failure?.text).toBe('');
    }
  });

  it('keeps aborting when a bare except wraps the loop', () => {
    const src = 'try:\n    while True:\n        pass\nexcept:\n    x = 1\n';
    for (const backend of ['monitoring', 'settrace'] as const) {
      const d = doc<Scenario>(
        `tk_ns['EXEC_LIMIT'] = 5000\nprint(json.dumps(run(${JSON.stringify(src)})))`,
        backend,
      );
      expect(d.status).toBe('error');
      expect(d.failure?.error).toBe(
        'ExecutionBudget: stopped after 5,000 executed lines — the block may not terminate',
      );
      expect(d.events?.lines).toBe(5000);
    }
  });

  it('produces identical events on monitoring and forced settrace', () => {
    const programs = [
      'x = 1\nfor n in range(3):\n    y = n\nanswer = x + y\n',
      'def add(a, b):\n    return a + b\n\nv = add(2, 3)\n',
      'def g():\n    yield 1\n    yield 2\n\nfor v in g():\n    pass\n',
      'def fact(n):\n    if n <= 1:\n        return 1\n    return n * fact(n - 1)\n\nfact(3)\n',
      "def catch():\n    try:\n        1 / 0\n    except ZeroDivisionError:\n        return 'ok'\n\ncatch()\n",
    ];
    for (const src of programs) {
      const monitoring = run(src, 'monitoring');
      const settrace = run(src, 'settrace');
      expect(monitoring.mode).toBe('monitoring');
      expect(settrace.mode).toBe('settrace');
      expect(settrace.events?.events).toEqual(monitoring.events?.events);
      expect(settrace.trace).toEqual(monitoring.trace);
      expect(settrace.flow).toEqual(monitoring.flow);
      expect(settrace.results).toEqual(monitoring.results);
      expect(settrace.failure).toEqual(monitoring.failure);
    }
  });

  it('steps one statement at a time, including semicolons', () => {
    const d = doc<Scenario>(`
src = "a = 1; b = 2\\nc = 3\\n"
tk_ns['lw_compile'](src)
ns = {'__name__': '__main__'}
steps = [tk_ns['lw_run_one'](ns, i) for i in range(4)]
print(json.dumps({
    'steps': steps,
    'split': ok(tk_ns['lw_split_json'](src)),
    'trace': ok(tk_ns['lw_trace']()),
    'events': ok(tk_ns['lw_events']()),
    'snapshot': ok(tk_ns['lw_snapshot'](ns)),
}))
`);
    expect(d.split).toEqual([
      ['a = 1; b = 2', 1, 1, 1],
      ['a = 1; b = 2', 1, 1, 1],
      ['c = 3', 2, 2, 2],
    ]);
    expect(d.steps).toEqual(['1', '1', '1', '0']);
    expect(d.trace).toEqual([
      [1, 2, 2, { end: 1, outer: true }],
      [2, 3, 1, { end: 2, outer: true }],
    ]);
    expect(d.events?.events).toEqual([
      ['l', 1, '<module>', 0, [['a', '1']]],
      ['l', 1, '<module>', 0, [['a', '1'], ['b', '2']]],
      ['l', 2, '<module>', 0, [['c', '3']]],
    ]);
    expect(d.events?.lines).toBe(3);
    expect(d.snapshot).toMatchObject({
      a: { repr: '1' },
      b: { repr: '2' },
      c: { repr: '3' },
    });
  });

  it('steps a generator across two calls', () => {
    const d = doc<Scenario>(`
src = "def g():\\n    yield 1\\n    yield 2\\n\\nit = g()\\na = next(it)\\nb = next(it)\\n"
tk_ns['lw_compile'](src)
ns = {'__name__': '__main__'}
steps = [tk_ns['lw_run_one'](ns, i) for i in range(5)]
print(json.dumps({
    'steps': steps,
    'events': ok(tk_ns['lw_events']()),
    'trace': ok(tk_ns['lw_trace']()),
    'snapshot': ok(tk_ns['lw_snapshot'](ns)),
}))
`);
    expect(d.steps).toEqual(['1', '1', '1', '1', '0']);
    expect(kinds(d, 'c', 'y', 's', 'r')).toEqual([
      ['c', 6, 'g', 1, []],
      ['y', 2, 'g', 1, '1'],
      ['s', 2, 'g', 1],
      ['y', 3, 'g', 1, '2'],
    ]);
    expect(d.events?.lines).toBe(6);
    expect(d.trace).toEqual([
      [1, 1, 1, { end: 3, name: 'g', outer: true }],
      [2, 1, 1, {}],
      [3, 1, 1, {}],
      [5, 2, 1, { end: 5, outer: true }],
      [6, 3, 1, { end: 6, outer: true }],
      [7, 4, 1, { end: 7, outer: true }],
    ]);
    expect(d.snapshot).toMatchObject({ a: { repr: '1' }, b: { repr: '2' } });
  });

  it('lw_begin resets the run but keeps the compiled objects', () => {
    const d = doc<{
      first: Scenario;
      cleared: { trace: Trace[]; events: EventData; results: unknown[] };
      second: Scenario;
    }>(`
tk_ns['lw_compile']("x = 1\\n")
ns = {'__name__': '__main__'}
tk_ns['lw_run_range'](ns, 0)
first = {'trace': ok(tk_ns['lw_trace']()), 'events': ok(tk_ns['lw_events']()), 'results': ok(tk_ns['lw_results']())}
tk_ns['lw_begin']()
cleared = {'trace': ok(tk_ns['lw_trace']()), 'events': ok(tk_ns['lw_events']()), 'results': ok(tk_ns['lw_results']())}
tk_ns['lw_run_range'](ns, 0)
second = {'trace': ok(tk_ns['lw_trace']()), 'events': ok(tk_ns['lw_events']()), 'results': ok(tk_ns['lw_results']())}
print(json.dumps({'first': first, 'cleared': cleared, 'second': second}))
`);
    expect(d.first.trace).toEqual([[1, 1, 1, { end: 1, outer: true }]]);
    expect(d.cleared.trace).toEqual([[1, 1, 0, { end: 1, outer: true }]]);
    expect(d.cleared.events.events).toEqual([]);
    expect(d.cleared.events.lines).toBe(0);
    expect(d.cleared.results).toEqual([]);
    expect(d.second.trace).toEqual(d.first.trace);
    expect(d.second.events.events).toEqual(d.first.events.events);
  });

  it('reads __future__ annotations observations', () => {
    const d = run(
      'from __future__ import annotations\ndef f(x: int) -> int:\n    return x\nf(\'a\')\n',
    );
    expect(d.annotations).toEqual([
      ['f(x)', 'int', 'str', false],
      ['f →', 'int', 'str', false],
    ]);
  });

  it('handles SystemExit variants without a traceback', () => {
    const out = doc<{
      rows: { status: string; error: string | null; exit: string | null; text: string }[];
    }>(`
rows = []
for src in ["import sys\\nsys.exit()\\n", "import sys\\nsys.exit(5)\\n", "import sys\\nsys.exit('bye')\\n"]:
    d = run(src)
    rows.append({'status': d['status'], 'error': d['failure']['error'],
                 'exit': d['failure']['exit'], 'text': d['failure']['text']})
print(json.dumps({'rows': rows}))
`);
    expect(out.rows.map((row) => [row.status, row.exit, row.error, row.text])).toEqual([
      ['exit', 'exit(0)', null, ''],
      ['exit', 'exit(5)', null, ''],
      ['exit', 'exit(1)', null, ''],
    ]);
  });

  it('records expression results and omits None and the docstring', () => {
    const d = run('"""doc"""\n1 + 1\nNone\n"x"\n');
    expect(d.results).toEqual([
      [2, '2'],
      [4, "'x'"],
    ]);
    expect(d.trace?.[0]).toEqual([1, 1, 1, { end: 1, outer: true }]);
  });

  it('compares declared annotations with every observed call', () => {
    const failing = run("def f(x: int) -> int:\n    return x\n\nf(1)\nf('x')\n");
    expect(failing.annotations).toEqual([
      ['f(x)', 'int', 'int, str', false],
      ['f →', 'int', 'int, str', false],
    ]);

    const union = run('def f(x: int | str) -> list[int]:\n    return [x]\n\nf(1)\nf(\'a\')\n');
    expect(union.annotations).toEqual([
      ['f(x)', 'int | str', 'int, str', true],
      ['f →', 'list[int]', 'list', true],
    ]);

    const generic = run('def f(x: list[int]) -> list[int]:\n    return x\n\nf([1])\nf([2])\n');
    expect(generic.annotations).toEqual([
      ['f(x)', 'list[int]', 'list', true],
      ['f →', 'list[int]', 'list', true],
    ]);

    const notCalled = run('def f(x: int) -> int:\n    return x\n');
    expect(notCalled.annotations).toEqual([
      ['f(x)', 'int', 'not called', true],
      ['f →', 'int', 'not returned', true],
    ]);
  });

  it('reports shared mutable objects but not interned scalars', () => {
    const d = run('a = [1, 2]\nb = a\nc = 1\nd = 1\ne = None\nf = None\n_ = 5\n');
    expect(d.snapshot?.a).toMatchObject({ group: 'collection', shared: 'b', size: 2 });
    expect(d.snapshot?.b).toMatchObject({ group: 'collection', shared: 'a', size: 2 });
    expect(d.snapshot?.a?.id).toBeDefined();
    expect(d.snapshot?.a?.id).toBe(d.snapshot?.b?.id);
    for (const name of ['c', 'd', 'e', 'f']) {
      expect(d.snapshot?.[name]?.shared).toBeUndefined();
      expect(d.snapshot?.[name]?.id).toBeUndefined();
    }
    expect(d.snapshot?._).toMatchObject({ group: 'scalar', repr: '5' });
  });

  it('includes single-underscore locals and skips dunder names', () => {
    const d = run(
      'def f(d):\n    a = 1\n    _b = 2\n    __c__ = 3\n    return 1 / d\n\nf(0)\n',
    );
    const locals = d.failure?.frames.at(-1)?.locals ?? {};
    expect(Object.keys(locals).sort()).toEqual(['_b', 'a', 'd']);
    expect(locals.__c__).toBeUndefined();
    expect(locals._b).toMatchObject({ repr: '2' });
  });

  it('reports an empty block as a clean run', () => {
    const d = run('');
    expect(d.status).toBe('done');
    expect(d.trace).toEqual([]);
    expect(d.flow).toEqual({
      hits: 0,
      overflow: false,
      data_truncated: false,
      loops: [],
      branches: [],
    });
    expect(d.events?.events).toEqual([]);
    expect(d.events?.lines).toBe(0);
    expect(d.snapshot).toEqual({});
    expect(d.failure?.error).toBeNull();
  });

  it('reports a syntax error without compiling', () => {
    const d = run('x = 1\nif:\n    pass\n');
    expect(d.check).toEqual([2, 'SyntaxError: invalid syntax']);
    expect(d.status).toBeNull();
    expect(d.trace).toBeUndefined();
  });

  it('reads watch names: aliases, attribute stores, cap 8, call funcs, dunders', () => {
    const src =
      'from math import pi as p\n' +
      'a = b = c = d = e = f = g = h = 1\n' +
      'i = j = 2\n' +
      '__hidden__ = 3\n' +
      'box = []\n' +
      'class O:\n' +
      '    pass\n' +
      'o = O()\n' +
      'o.attr = 4\n' +
      'str(p)\n';
    const d = run(src);
    const watchNames = (line: number): string[] => {
      const chips = lineData(d, line)[0] ?? [];
      return chips.map((chip) => (Array.isArray(chip) ? String(chip[0]) : ''));
    };
    expect(watchNames(1)).toEqual(['p']);
    expect(watchNames(2)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    expect(watchNames(3)).toEqual(['i', 'j']);
    expect(watchNames(4)).toEqual([]);
    expect(watchNames(8)).toEqual(['o']);
    expect(watchNames(9)).toEqual(['o']);
    expect(watchNames(10)).toEqual(['p']);
    expect(d.snapshot?.__hidden__).toBeUndefined();
    expect(d.snapshot?.p).toMatchObject({ type: 'float', repr: '3.141592653589793' });
  });

  it('traces decorated functions and their observed annotation types', () => {
    const d = run(
      'def deco(fn):\n' +
      '    return fn\n' +
      '@deco\n' +
      'def add(n: int) -> int:\n' +
      '    return n + 1\n' +
      'x = add(2)\n',
    );
    expect(kinds(d, 'c').find((event) => event[2] === 'add'))
      .toEqual(['c', 6, 'add', 1, [['n', '2']]]);
    expect(kinds(d, 'r').some((event) => event[2] === 'add' && event[4] === '3')).toBe(true);
    expect(d.annotations).toEqual(expect.arrayContaining([
      ['add(n)', 'int', 'int', true],
      ['add →', 'int', 'int', true],
    ]));
  });

  it('reads module globals inside a function frame', () => {
    const d = run(
      'RATE = 3\n' +
      'def scale(n):\n' +
      '    return n * RATE\n' +
      'x = scale(2)\n',
    );
    expect(lineData(d, 3).flat()).toEqual(expect.arrayContaining([['n', '2'], ['RATE', '3']]));
  });

  it('does not trace a function compiled by an earlier block of a shared session', () => {
    const d = doc<{ status: string; x: number; events: EventData; trace: Trace[] }>(`
import json
ns = {'__name__': '__main__'}
tk_ns['lw_compile']("def f(n):\\n    x = n * 2\\n    return x\\n")
tk_ns['lw_run_range'](ns, 0, True)
tk_ns['lw_begin']()
tk_ns['lw_compile']("x = f(3)\\n")
status = tk_ns['lw_run_range'](ns, 0, True)
print(json.dumps({'status': status, 'x': ns['x'],
                  'events': ok(tk_ns['lw_events']()),
                  'trace': ok(tk_ns['lw_trace']())}))
`);
    expect(d.status).toBe('done');
    expect(d.x).toBe(6);
    // the earlier block's function body is another source; this block's
    // timeline holds its own line only, with the value it left behind
    expect(d.events.events).toEqual([['l', 1, '<module>', 0, [['x', '6']]]]);
    expect(d.events.lines).toBe(1);
    expect(d.trace.map(([line, , hits]) => [line, hits])).toEqual([[1, 1]]);
  });

  it("keeps an earlier block's failing frames out of this block's traceback", () => {
    const d = doc<{ status: string; failure: Failure; events: EventData }>(`
import json
ns = {'__name__': '__main__'}
tk_ns['lw_compile']("def f(n):\\n    return 1 / n\\n")
tk_ns['lw_run_range'](ns, 0, True)
tk_ns['lw_begin']()
tk_ns['lw_compile']("x = f(0)\\n")
status = tk_ns['lw_run_range'](ns, 0, True)
print(json.dumps({'status': status, 'failure': ok(tk_ns['lw_fail_exc']()),
                  'events': ok(tk_ns['lw_events']())}))
`);
    expect(d.status).toBe('error');
    expect(d.failure.error).toBe('ZeroDivisionError: division by zero');
    expect(d.failure.traceback).toEqual([['<module>', 1]]);
    expect(d.failure.frames.map((frame) => frame.fn)).toEqual(['<module>']);
    expect(d.failure.text).toContain('x = f(0)');
    expect(d.failure.text).not.toContain('1 / n');
    expect(d.events.lines).toBe(1);
  });
});

/* The embedded copy must be the file that is tested — a drift check that
 * runs even where no host interpreter exists. */
describe('toolkit embedding', () => {
  it('embeds src/toolkit.py verbatim', () => {
    expect(TOOLKIT_SOURCE).toBe(readFileSync(TOOLKIT, 'utf8'));
  });
});
