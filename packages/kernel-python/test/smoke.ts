// Smoke: drive PythonSession against the real Pyodide build in node — the
// same interpreter the browser lazy-loads from vendor-python/ (dev, served
// from node_modules) or dist/vendor-python/ (build). The browser loader
// itself (script tag + indexURL against vendor-python/) needs a DOM; here
// the engine is injected through the session's loader seam instead.
//
//   bun packages/kernel-python/test/smoke.ts
//
// Excluded from vitest (include is **/*.test.ts) on purpose: booting
// Pyodide takes seconds, not milliseconds.

import { Window } from 'happy-dom';
import { loadPyodide, type PyodideInterface } from 'pyodide';
import { pythonKernel } from '../src/kernel';
import { PythonSession } from '../src/session';
import { renderBlockResults } from '../../core/src/block-io';
import type { Field, Panel } from '../src/types';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`smoke FAIL: ${msg}`);
  console.log('ok   ' + msg);
}

function panelOf(s: PythonSession, id: string): Panel | undefined {
  return s.state().find((p) => p.id === id);
}

function consoleText(s: PythonSession): string {
  // by id: the panels also carry non-program sections, and only this one is
  // the block's own stdout/stderr
  const panel = panelOf(s, 'py-console');
  return panel?.kind === 'console' ? panel.text : '';
}

function fieldsOf(s: PythonSession, id = 'py-vars'): Field[] {
  const panel = panelOf(s, id);
  return panel?.kind === 'fields' ? panel.fields : [];
}

function htmlOf(s: PythonSession, id: string): string {
  const panel = panelOf(s, id);
  return panel?.kind === 'html' ? panel.html : '';
}

function inlineOf(s: PythonSession, id: string): boolean | undefined {
  const panel = panelOf(s, id);
  return panel?.kind === 'html' ? panel.inline : undefined;
}

/** Parse a trusted html section into a throwaway DOM (bun has no document). */
function domOf(html: string): HTMLElement {
  const win = new Window();
  const host = win.document.createElement('div');
  host.innerHTML = html;
  return host as unknown as HTMLElement;
}

/** [line, hits] for every coverage row of the trace table. */
function traceRows(s: PythonSession): { line: number; hits: number }[] {
  return [...domOf(htmlOf(s, 'py-trace')).querySelectorAll('tr[data-line]')].map((tr) => ({
    line: Number(tr.getAttribute('data-line')),
    hits: Number(tr.getAttribute('data-hits') ?? '0'),
  }));
}

function fieldMap(s: PythonSession, id = 'py-vars'): Map<string, Field> {
  return new Map(fieldsOf(s, id).map((f) => [f.key, f] as const));
}

async function main(): Promise<void> {
  assert(pythonKernel.id === 'python', 'kernel id is python');
  assert(pythonKernel.label === 'Python · Pyodide', 'kernel label');
  assert(pythonKernel.features?.stepping === true && pythonKernel.features.breakpoints === false,
    'stepping enabled, breakpoints disabled');

  const py: PyodideInterface = await loadPyodide();
  const makeSession = (): PythonSession => new PythonSession(() => Promise.resolve(py));
  assert(py.runPython('import sys; sys.monitoring is not None') === true,
    'CPython has sys.monitoring (the engine hook)');

  // 1. hello + arithmetic: stdout captured verbatim, statement steps counted.
  const s1 = makeSession();
  const l1 = await s1.load('print("Hello, Python!")\nprint("2 + 3 * 4 =", 2 + 3 * 4)\n');
  assert(l1.ok, 'load ok');
  const r1 = await s1.run();
  assert(r1.finished && r1.steps === 2 && r1.exit === undefined && r1.error === undefined,
    `run finished, steps 2, no exit/error (${JSON.stringify(r1)})`);
  assert(consoleText(s1) === 'Hello, Python!\n2 + 3 * 4 = 14\n',
    `stdout captured exactly (got ${JSON.stringify(consoleText(s1))})`);
  assert(traceRows(s1).map((r) => r.line).join(',') === '1,2',
    'trace lists the two executed lines');

  // 2. the timeline: line rows with post-line values; inspector-only html.
  const events = htmlOf(s1, 'py-events');
  assert(events.includes('data-kind="line"') && events.includes('class="py-trace py-events"'),
    'timeline has line rows');
  assert(inlineOf(s1, 'py-events') === false && inlineOf(s1, 'py-trace') === false,
    'timeline and coverage are inspector-only');

  // 3. clean renderBlockResults: console only, no duplicated timeline.
  const win = new Window();
  const slot = win.document.createElement('div');
  renderBlockResults(slot, s1.state(), win.document as unknown as Document);
  assert(slot.children.length === 1 && slot.querySelector('pre')?.textContent === consoleText(s1),
    `results slot is the console alone (${slot.children.length} children)`);
  assert(slot.querySelector('.py-events') === null && slot.querySelector('.py-table') === null,
    'results slot carries no timeline markup');

  // 4. loop + list: variables panel shows n and squares with types; line rows
  //    carry the values after the line ran.
  const s2 = makeSession();
  await s2.load('squares = []\nfor n in range(1, 6):\n    squares.append(n * n)\nprint("squares:", squares)\n');
  const r2 = await s2.run();
  assert(r2.finished && r2.steps === 3, `loop block finished in 3 statements (${JSON.stringify(r2)})`);
  assert(consoleText(s2) === 'squares: [1, 4, 9, 16, 25]\n', 'loop stdout');
  const v2 = fieldMap(s2);
  assert(v2.get('n')?.value === '5' && v2.get('n')?.changed === true,
    'field n = 5 (changed)');
  assert(v2.get('n')?.sub?.includes('int') === true, `n is an int (${v2.get('n')?.sub})`);
  assert(v2.get('squares')?.value.startsWith('[1, 4, 9, 16, 25]') === true,
    `field squares = [1, 4, 9, 16, 25] (got ${v2.get('squares')?.value})`);
  assert(v2.get('squares')?.sub?.includes('len 5') === true,
    `squares is a list of 5 (${v2.get('squares')?.sub})`);
  // the loop header ran six times (five iterations + the failing range test)
  assert(traceRows(s2).find((r) => r.line === 2)?.hits === 6,
    `loop header hit 6 times (${traceRows(s2).find((r) => r.line === 2)?.hits})`);
  const loopEvents = htmlOf(s2, 'py-events');
  assert(loopEvents.includes('py-chip') && loopEvents.includes('squares'),
    'timeline chips show the live names');
  assert(fieldsOf(s2, 'py-progress').find((f) => f.key === 'lines') !== undefined,
    'progress panel reports executed lines');

  // 5. fib: call and return rows, call aggregates, function global.
  const s3 = makeSession();
  await s3.load('def fib(n):\n    a, b = 0, 1\n    for _ in range(n):\n        a, b = b, a + b\n    return a\n\nprint("fib(10) =", fib(10))\n');
  const r3 = await s3.run();
  assert(r3.finished && consoleText(s3) === 'fib(10) = 55\n', 'fib(10) = 55');
  const callEvents = htmlOf(s3, 'py-events');
  assert(callEvents.includes('→ fib(n=10)'), 'timeline has the call row with arguments');
  assert(callEvents.includes('← fib → 55'), 'timeline has the return row with the value');
  assert(fieldsOf(s3, 'py-progress').find((f) => f.key === 'calls')?.value === '1',
    'progress counts the one fib call');
  assert(fieldMap(s3).get('fib')?.sub?.includes('function') === true, 'fib is a function');
  assert(!['a', 'b', '_', 'n'].some((k) => fieldMap(s3).has(k)),
    'loop locals are not module variables');

  // 6. stepping: one top-level statement per Step, pausedAt = next line.
  const s6 = makeSession();
  await s6.load('x = 1\ny = x + 1\nprint(y)\n');
  const st1 = await s6.step();
  assert(st1.ran && st1.result?.finished === false && st1.result.pausedAt === 2,
    `step 1 pauses at line 2 (${JSON.stringify(st1.result)})`);
  assert(fieldsOf(s6, 'py-progress').find((f) => f.key === 'statements')?.value === '1/3',
    'progress shows 1 of 3 statements');
  assert(fieldMap(s6).get('x')?.value === '1', 'x = 1 after the first step');
  const st2 = await s6.step();
  assert(st2.ran && st2.result?.pausedAt === 3, 'step 2 pauses at line 3');
  assert(fieldMap(s6).get('y')?.value === '2', 'y = 2 after the second step');
  const st3 = await s6.step();
  assert(st3.ran && st3.result?.finished === true && consoleText(s6) === '2\n',
    `step 3 finishes the block (${JSON.stringify(st3.result)})`);
  const st4 = await s6.step();
  assert(st4.ran === false && st4.result?.finished === true && st4.result.steps === 0,
    'a step after the end does not run');
  assert(traceRows(s6).filter((r) => r.hits > 0).length === 3,
    'all three lines were executed, one statement per step');

  // 7. generator across steps: yields and resumes land in the timeline.
  const s7 = makeSession();
  await s7.load('def gen():\n    yield 1\n    yield 2\ng = gen()\nprint(next(g))\nprint(next(g))\n');
  const g1 = await s7.step();
  assert(g1.ran && g1.result?.pausedAt === 4, 'def step pauses at the assignment');
  await s7.step();
  const g3 = await s7.step();
  assert(g3.ran && g3.result?.pausedAt === 6 && consoleText(s7) === '1\n',
    'first next() prints 1 while paused before the second');
  const g4 = await s7.step();
  assert(g4.ran && g4.result?.finished === true && consoleText(s7) === '1\n2\n',
    'the generator finished across steps');
  const yieldEvents = htmlOf(s7, 'py-events');
  assert(yieldEvents.includes('⇢ gen yielded 1') && yieldEvents.includes('⇢ gen yielded 2'),
    'timeline shows both yields');
  assert(!yieldEvents.includes('data-kind="resume"'), 'timeline skips resume bookkeeping rows');

  // 8. expression results + docstring omission.
  const s8 = makeSession();
  await s8.load('"""not a result"""\n2 + 3 * 4\n');
  const r8 = await s8.run();
  assert(r8.finished && r8.steps === 2, 'expression block finished');
  const results = fieldsOf(s8, 'py-results');
  assert(results.length === 1 && results[0]?.key === 'line 2' && results[0]?.value === '14',
    `only the expression statement records a result (${JSON.stringify(results)})`);

  // 9. long traced loop: finishes under the event budget, in sane time.
  const s9 = makeSession();
  await s9.load('total = 0\nfor i in range(100000):\n    total += i\nprint(total)\n');
  const started = Date.now();
  const r9 = await s9.run();
  const elapsed = Date.now() - started;
  assert(r9.finished, `long loop finished (${JSON.stringify(r9)})`);
  assert(consoleText(s9) === '4999950000\n', 'long loop sum');
  assert(elapsed < 15000, `long traced loop completed in ${elapsed} ms`);
  const lines9 = fieldsOf(s9, 'py-progress').find((f) => f.key === 'lines');
  assert(lines9 !== undefined && Number(lines9.value) > 100000,
    `progress counted the loop's lines (${lines9?.value})`);
  assert(lines9?.sub?.includes('data trace stopped') === true,
    'the event budget stopped the data trace');

  // 10. runtime error: lw_fail_exc story, traceback in the console, failed rows.
  const se = makeSession();
  await se.load('total = 0\n1 / 0\n');
  const re = await se.run();
  assert(!re.finished && re.error === 'ZeroDivisionError: division by zero',
    `runtime error is type + message (${JSON.stringify(re.error)})`);
  const outE = consoleText(se);
  assert(outE.includes('Traceback (most recent call last)') && outE.includes('lesson.py')
    && outE.includes('1 / 0'), 'console gets the lesson traceback');
  assert(outE.split('ZeroDivisionError').length === 2, 'traceback appears exactly once');
  const tb = panelOf(se, 'py-traceback');
  assert(tb?.kind === 'listing' && tb.rows.some((r) => r.current === true && r.line === 2),
    'traceback marks the failing frame (line 2)');
  assert(domOf(htmlOf(se, 'py-trace')).querySelector('tr.py-failed') !== null,
    'coverage marks the failing line');

  // 11. SystemExit is a clean terminal exit: exit code, no traceback panels.
  const sx = makeSession();
  await sx.load('print("bye")\nraise SystemExit(0)\n');
  const rx = await sx.run();
  assert(rx.finished && rx.steps === 2 && rx.exit === 'exit(0)' && rx.error === undefined,
    `SystemExit finishes with exit(0) (${JSON.stringify(rx)})`);
  assert(consoleText(sx) === 'bye\n', 'SystemExit keeps the output before it');
  assert(panelOf(sx, 'py-traceback') === undefined && panelOf(sx, 'py-locals') === undefined,
    'SystemExit renders no traceback or locals panels');

  // 12. syntax error: CPython's exact line, nothing compiled.
  const ss = makeSession();
  const ls = await ss.load('x = 1\ny =\n');
  assert(!ls.ok && ls.line === 2 && /SyntaxError/.test(ls.message),
    `syntax error on line 2 (${JSON.stringify(ls)})`);

  // 13. forced line budget: terminal ExecutionBudget, no traceback text.
  py.runPython('EXEC_LIMIT = 50');
  try {
    const sb = makeSession();
    await sb.load('total = 0\nfor i in range(1000):\n    total += i\n');
    const rb = await sb.run();
    assert(!rb.finished && rb.error?.startsWith('ExecutionBudget: stopped after 50 executed lines') === true,
      `forced budget aborts (${JSON.stringify(rb.error)})`);
    assert(consoleText(sb) === '', 'budget abort writes no traceback to the console');
    assert(fieldsOf(sb, 'py-progress').some((f) => f.key === 'budget' && f.value === 'stopped'),
      'progress panel marks the budget stop');
  } finally {
    py.runPython('EXEC_LIMIT = 2_000_000');
  }

  // 13b. the default budget terminates a real infinite loop in bounded time
  //      instead of hanging the single-threaded engine.
  const db = makeSession();
  await db.load('while True:\n    pass\n');
  const abortStart = Date.now();
  const rd = await db.run();
  const abortMs = Date.now() - abortStart;
  assert(rd.error?.startsWith('ExecutionBudget: stopped after 2,000,000 executed lines') === true,
    `default budget aborts (${JSON.stringify(rd.error)})`);
  assert(abortMs < 15000, `default budget aborts in bounded time (${abortMs} ms)`);

  // 14. fresh namespace: another block cannot see s2's globals.
  const l13 = await s1.load('print(squares)\n');
  assert(l13.ok, 'cross-block name compiles');
  const r13 = await s1.run();
  assert(!r13.finished && r13.error !== undefined && r13.error.startsWith('NameError'),
    `fresh namespace → NameError (${JSON.stringify(r13.error)})`);

  // 15. unflushed stdout tail: captured by its own session, never dropped
  //     and never leaked into the next session's console.
  const st = makeSession();
  await st.load("print('no-newline tail', end='')\n");
  const rt = await st.run();
  assert(rt.finished, 'tail block finished');
  assert(consoleText(st) === 'no-newline tail',
    `unflushed tail captured verbatim (got ${JSON.stringify(consoleText(st))})`);
  const stNext = makeSession();
  await stNext.load('print("second")\n');
  await stNext.run();
  assert(consoleText(stNext) === 'second\n',
    `next session sees only its own output (got ${JSON.stringify(consoleText(stNext))})`);

  // 16. :session — resume continues the same namespace across blocks.
  assert(typeof pythonKernel.createSession().resume === 'function',
    'python kernel sessions expose resume()');
  const sh = makeSession();
  const sh1 = await sh.load("x = 41\nprint('first', x)\n");
  assert(sh1.ok && sh1.summary.startsWith('loaded ·'),
    `shared block1 loads (${JSON.stringify(sh1)})`);
  await sh.run();
  assert(consoleText(sh) === 'first 41\n',
    `shared block1 console (got ${JSON.stringify(consoleText(sh))})`);
  const sh2 = await sh.resume("x += 1\nprint('second', x)\n");
  assert(sh2.ok && sh2.summary.startsWith('resumed ·'),
    `shared block2 resumes (${JSON.stringify(sh2)})`);
  await sh.run();
  assert(consoleText(sh) === 'second 42\n',
    `resumed block sees x = 41 and shows only its output (got ${JSON.stringify(consoleText(sh))})`);
  const sh3 = await sh.resume("print('third', x)\n");
  assert(sh3.ok, `shared block3 resumes (${JSON.stringify(sh3)})`);
  await sh.run();
  assert(consoleText(sh) === 'third 42\n',
    `third block still sees the live namespace (got ${JSON.stringify(consoleText(sh))})`);

  // 16b. a shared session keeps earlier definitions alive, but their line
  //      numbers belong to another block's source: this block's timeline and
  //      coverage must describe this block only.
  const shf = makeSession();
  const shf1 = await shf.load('def f(n):\n    x = n * 2\n    return x\n');
  assert(shf1.ok, `shared-function block1 loads (${JSON.stringify(shf1)})`);
  await shf.run();
  const shf2 = await shf.resume('y = f(3)\n');
  assert(shf2.ok, `shared-function block2 resumes (${JSON.stringify(shf2)})`);
  await shf.run();
  const sharedEvents = htmlOf(shf, 'py-events');
  assert(sharedEvents.includes('data-line="1"')
    && !sharedEvents.includes('data-line="2"')
    && !sharedEvents.includes('data-line="3"'),
  'shared session timeline traces only the current block\'s lines');
  assert(sharedEvents.includes('<span class="py-name">y</span> = <span class="py-val">6</span>'),
    'shared function call result lands on the current block\'s line');
  assert(traceRows(shf).map((row) => row.line).join(',') === '1',
    'shared session coverage lists only the current block\'s lines');

  // 17. failed resume: the panels must not keep describing the previous
  //     block, and the live namespace must survive for the next resume.
  const sf = makeSession();
  const sf1 = await sf.load("x = 41\nprint('first', x)\n");
  assert(sf1.ok, `failed-resume block1 loads (${JSON.stringify(sf1)})`);
  await sf.run();
  assert(consoleText(sf) === 'first 41\n',
    `failed-resume block1 console (got ${JSON.stringify(consoleText(sf))})`);
  const sfBad = await sf.resume('y =\n');
  assert(!sfBad.ok && sfBad.line === 1 && /SyntaxError/.test(sfBad.message),
    `failed resume reports the syntax error (${JSON.stringify(sfBad)})`);
  assert(consoleText(sf) === '',
    `failed resume clears the console (got ${JSON.stringify(consoleText(sf))})`);
  assert(fieldsOf(sf).length === 0,
    `failed resume leaves no variables panel (got ${JSON.stringify(fieldsOf(sf))})`);
  assert(panelOf(sf, 'py-events') === undefined,
    'failed resume clears the timeline too');
  const sf2 = await sf.resume('print(x)\n');
  assert(sf2.ok, `resume after the failure loads (${JSON.stringify(sf2)})`);
  await sf.run();
  assert(consoleText(sf) === '41\n',
    `resume after the failure still sees x = 41 (got ${JSON.stringify(consoleText(sf))})`);

  console.log('\nALL PYTHON KERNEL SMOKE CHECKS PASSED');
}

main().catch((e: unknown) => {
  console.error(e);
  throw e; // top-level: the process exits non-zero on failure
});
