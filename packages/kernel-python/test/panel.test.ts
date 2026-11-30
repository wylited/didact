// The python kernel's under-the-hood panels: pure logic over fixed inputs.
//
// Everything asserted here is a rule the panel has to obey, checked by
// construction: the event parser's validation, the exact bytes of every
// timeline/coverage row, escaping, the row cap, panel order and inline
// flags, grouping, aliasing, all-frame locals and results. No Pyodide, no
// DOM, no snapshots — a failure names the rule.
import { describe, expect, it } from 'vitest';
import {
  annotationFields,
  buildPanels,
  escapeHtml,
  eventsHtml,
  flowSummary,
  groupedFields,
  orderedNames,
  parseEvents,
  progressPanel,
  sourceLines,
  traceHtml,
  tracebackRows,
  varRow,
  type AnnotationRow,
  type EventData,
  type EventRow,
  type FailureData,
  type FlowData,
  type RawEventData,
  type TraceRow,
  type VarInfo,
  type XrayData,
} from '../src/xray';
import type { Field, Panel } from '../src/types';

const v = (group: VarInfo['group'], type: string, repr: string, size: number | null = null): VarInfo => ({ group, type, repr, size });

const flow = (over: Partial<FlowData> = {}): FlowData => ({
  hits: 0, overflow: false, dataTruncated: false, loops: [], branches: [], ...over,
});

const rawEvent = (...parts: unknown[]): RawEventData['events'][number] =>
  parts as unknown as RawEventData['events'][number];

describe('parseEvents', () => {
  it('validates and flattens every event kind, including the changed flag', () => {
    const raw: RawEventData = {
      events: [
        rawEvent('c', 10, 'fib', 1, [['n', '10']]),
        rawEvent('l', 3, 'fib', 2, [['squares', '[1, 4]', 1], ['n', '2']]),
        rawEvent('r', 6, 'fib', 1, '55'),
        rawEvent('y', 4, 'gen', 1, '1'),
        rawEvent('s', 7, 'gen', 1),
        rawEvent('e', 2, '<module>', 0, 'ZeroDivisionError: division by zero'),
      ],
      truncated: true,
      lines: 99,
      elapsed_ms: 12.5,
      calls: [['fib', 2, 1.5, 0.75]],
    };
    expect(parseEvents(raw)).toEqual({
      events: [
        { kind: 'call', line: 10, fn: 'fib', depth: 1, args: [{ name: 'n', value: '10' }] },
        {
          kind: 'line', line: 3, fn: 'fib', depth: 2,
          data: [
            { name: 'squares', value: '[1, 4]', changed: true },
            { name: 'n', value: '2', changed: false },
          ],
        },
        { kind: 'return', line: 6, fn: 'fib', depth: 1, value: '55' },
        { kind: 'yield', line: 4, fn: 'gen', depth: 1, value: '1' },
        { kind: 'resume', line: 7, fn: 'gen', depth: 1 },
        { kind: 'exception', line: 2, fn: '<module>', depth: 0, error: 'ZeroDivisionError: division by zero' },
      ],
      truncated: true,
      lines: 99,
      elapsedMs: 12.5,
      calls: [['fib', 2, 1.5, 0.75]],
    });
  });

  it('returns null for a run that recorded no events', () => {
    expect(parseEvents(null)).toBeNull();
  });

  it('drops unknown kinds and malformed numeric/payload rows instead of guessing', () => {
    const raw: RawEventData = {
      events: [
        rawEvent('x', 1, 'f', 0, 'future'),
        rawEvent('l', Number.NaN, 'f', 0, []),
        rawEvent('l', 1, 7, 0, []),
        rawEvent('l', 1, 'f', Infinity, []),
        rawEvent('l', 1, 'f', 0, 'not-a-list'),
        rawEvent('l', 1, 'f', 0, [['a', 3]]),
        rawEvent('l', 1, 'f', 0, [['a']]),
        rawEvent('c', 1, 'f', 0, [['ok', '1'], ['bad']]),
        rawEvent('r', 1, 'f', 0, 7),
        rawEvent('e', 1, 'f', 0, null),
        rawEvent('l', 5, 'f', 0, []),
      ],
      truncated: false,
      lines: 1,
      elapsed_ms: 1,
      calls: [
        ['ok', 2, 1, 0.5],
        ['nan', Number.NaN, 0, 0],
        ['short', 1, 0],
      ] as unknown as RawEventData['calls'],
    };
    const parsed = parseEvents(raw);
    expect(parsed!.events).toEqual([
      { kind: 'line', line: 5, fn: 'f', depth: 0, data: [] },
    ]);
    expect(parsed!.calls).toEqual([['ok', 2, 1, 0.5]]);
  });

  it('uses zero/false for unusable run totals', () => {
    const raw = {
      events: [], truncated: 'yes', lines: Number.NaN, elapsed_ms: Infinity, calls: [],
    } as unknown as RawEventData;
    expect(parseEvents(raw)).toEqual({
      events: [], truncated: false, lines: 0, elapsedMs: 0, calls: [],
    });
  });
});

describe('eventsHtml', () => {
  const source = sourceLines('squares = []\nfor n in range(1, 3):\n    squares.append(n * n)\nprint(squares)\ndef fib(n):\n    return n\ngen()\n');

  const data: EventData = {
    events: [
      { kind: 'call', line: 10, fn: 'fib', depth: 1, args: [{ name: 'n', value: '10' }] },
      {
        kind: 'line', line: 3, fn: '<module>', depth: 2,
        data: [
          { name: 'squares', value: '[1, 4]', changed: true },
          { name: 'n', value: '2', changed: false },
        ],
      },
      { kind: 'return', line: 6, fn: 'fib', depth: 1, value: '55' },
      { kind: 'yield', line: 4, fn: 'gen', depth: 1, value: '1' },
      { kind: 'resume', line: 7, fn: 'gen', depth: 1 },
      { kind: 'exception', line: 2, fn: '<module>', depth: 0, error: 'ZeroDivisionError: division by zero' },
    ],
    truncated: false,
    lines: 6,
    elapsedMs: 2,
    calls: [],
  };

  it('renders the exact table hooks for every event kind and skips resume', () => {
    const expected = '<div class="py-flow">6 lines executed</div>'
      + '<table class="py-trace py-events"><tbody>'
      + '<tr class="py-call py-depth-1" data-kind="call" data-line="10">'
        + '<td class="py-num">10</td><td class="py-code" colspan="2">→ fib(n=10)</td></tr>'
      + '<tr class="py-line py-depth-2" data-kind="line" data-line="3">'
        + '<td class="py-num">3</td><td class="py-code">    squares.append(n * n)</td>'
        + '<td class="py-data">'
        + '<span class="py-chip py-chg"><span class="py-name">squares</span> = <span class="py-val">[1, 4]</span></span>'
        + '<span class="py-chip"><span class="py-name">n</span> = <span class="py-val">2</span></span>'
        + '</td></tr>'
      + '<tr class="py-ret py-depth-1" data-kind="return" data-line="6">'
        + '<td class="py-num">6</td><td class="py-code" colspan="2">← fib → 55</td></tr>'
      + '<tr class="py-yield py-depth-1" data-kind="yield" data-line="4">'
        + '<td class="py-num">4</td><td class="py-code" colspan="2">⇢ gen yielded 1</td></tr>'
      + '<tr class="py-exc py-depth-0 py-failed" data-kind="exception" data-line="2">'
        + '<td class="py-num">2</td><td class="py-code" colspan="2">✗ ZeroDivisionError: division by zero</td></tr>'
      + '</tbody></table>';
    expect(eventsHtml(data, source, 2)).toBe(expected);
  });

  it('marks only line rows on the failure line as failed', () => {
    const html = eventsHtml({
      ...data,
      events: [
        { kind: 'line', line: 3, fn: 'f', depth: 2, data: [] },
        { kind: 'line', line: 4, fn: 'f', depth: 2, data: [] },
      ],
    }, source, 4);
    expect(html).toContain('<tr class="py-line py-depth-2" data-kind="line" data-line="3">');
    expect(html).toContain('<tr class="py-line py-depth-2 py-failed" data-kind="line" data-line="4">');
  });

  it('clamps depth classes to 0..6', () => {
    const html = eventsHtml({
      ...data,
      events: [
        { kind: 'line', line: 1, fn: 'f', depth: 9, data: [] },
        { kind: 'line', line: 2, fn: 'f', depth: -2, data: [] },
        { kind: 'line', line: 3, fn: 'f', depth: 6, data: [] },
      ],
    }, source);
    expect(html).toContain('class="py-line py-depth-6"');
    expect(html).toContain('class="py-line py-depth-0"');
    expect(html.match(/py-depth-6/g)).toHaveLength(2);
  });

  it('escapes the source, function names, arguments, values and exception text', () => {
    const html = eventsHtml({
      events: [
        { kind: 'line', line: 1, fn: 'f', depth: 0, data: [{ name: '<x>', value: '&"', changed: true }] },
        { kind: 'call', line: 1, fn: '<f>', depth: 1, args: [{ name: 'a', value: '<1>' }] },
        { kind: 'return', line: 1, fn: '<g>', depth: 1, value: '<v>' },
        { kind: 'yield', line: 1, fn: '<h>', depth: 1, value: '"y"' },
        { kind: 'exception', line: 1, fn: 'f', depth: 0, error: '<boom & "x">' },
      ],
      truncated: false,
      lines: 1,
      elapsedMs: 0,
      calls: [],
    }, ['if a < b and "x":']);
    expect(html).toContain('<td class="py-code">if a &lt; b and &quot;x&quot;:</td>');
    expect(html).toContain('<span class="py-name">&lt;x&gt;</span> = <span class="py-val">&amp;&quot;</span>');
    expect(html).toContain('→ &lt;f&gt;(a=&lt;1&gt;)');
    expect(html).toContain('← &lt;g&gt; → &lt;v&gt;');
    expect(html).toContain('⇢ &lt;h&gt; yielded &quot;y&quot;');
    expect(html).toContain('✗ &lt;boom &amp; &quot;x&quot;&gt;');
    expect(html).not.toContain('<x>');
    expect(html).not.toContain('<boom');
  });

  it('caps at 400 rendered rows and says how many events it withheld', () => {
    const events: EventRow[] = Array.from({ length: 405 }, (_, i) => ({
      kind: 'line' as const, line: i + 1, fn: '<module>', depth: 0, data: [],
    }));
    const html = eventsHtml(
      { events, truncated: false, lines: 405, elapsedMs: 0, calls: [] },
      Array.from({ length: 405 }, (_, i) => `x${i + 1} = ${i + 1}`),
    );
    expect(html.match(/data-kind="line"/g)).toHaveLength(400);
    expect(html).toContain('<tr class="py-more"><td colspan="3">… 5 more events recorded · 405 lines executed</td></tr>');
    expect(html).not.toContain('<td class="py-num">401</td>');
  });

  it('notes the event budget after the table and in the flow sentence', () => {
    const html = eventsHtml(
      { events: [{ kind: 'line', line: 1, fn: 'f', depth: 0, data: [] }], truncated: true, lines: 10, elapsedMs: 0, calls: [] },
      ['x = 1'],
    );
    expect(html.startsWith('<div class="py-flow">10 lines executed · data trace stopped at the event budget</div>')).toBe(true);
    expect(html.endsWith('</tbody></table><div class="py-more">data trace stopped at the event budget</div>')).toBe(true);
  });

  it('renders an empty timeline without inventing rows', () => {
    expect(eventsHtml({ events: [], truncated: false, lines: 0, elapsedMs: 0, calls: [] }, []))
      .toBe('<div class="py-flow">no lines executed</div><table class="py-trace py-events"><tbody></tbody></table>');
  });
});

describe('orderedNames', () => {
  it('sorts names the way Python sorts strings (Unicode code units)', () => {
    expect(orderedNames(['b', 'A', 'a', 'B', '_x', 'ä'])).toEqual(['A', 'B', '_x', 'a', 'b', 'ä']);
    expect(orderedNames([])).toEqual([]);
  });
});

describe('groupedFields', () => {
  const vars = new Map<string, VarInfo>([
    ['total', v('scalar', 'int', '42')],
    ['name', v('scalar', 'str', "'ada'")],
    ['squares', v('collection', 'list', '[1, 4, 9]', 3)],
    ['lookup', v('collection', 'dict', "{'a': 1}", 1)],
    ['word', v('collection', 'str', "'hi'", 2)],
    ['fib', v('function', 'function', '<function fib at 0x1>')],
    ['Node', v('class', 'type', "<class '__main__.Node'>")],
    ['math', v('module', 'module', '<module math>')],
  ]);

  it('emits the groups in a fixed order, each sorted by name, with a count label', () => {
    const fields = groupedFields(vars, null);
    expect(fields.map((f) => f.key)).toEqual([
      'scalars · 2', 'name', 'total',
      'collections · 3', 'lookup', 'squares', 'word',
      'functions · 1', 'fib',
      'classes · 1', 'Node',
      'modules-imported · 1', 'math',
    ]);
  });

  it('writes length and a short summary into the row sub, never into the value', () => {
    const fields = groupedFields(vars, null);
    const byKey = new Map(fields.map((f) => [f.key, f] as const));
    expect(byKey.get('squares')!.value).toBe('[1, 4, 9]');
    expect(byKey.get('squares')!.sub).toBe('list · len 3 · 3 items');
    expect(byKey.get('lookup')!.sub).toBe('dict · len 1 · 1 key');
    expect(byKey.get('word')!.sub).toBe('str · len 2 · 2 chars');
    expect(byKey.get('total')!.sub).toBe('int');
    expect(byKey.get('fib')!.sub).toBe('function');
  });

  it('marks exactly the variables whose repr changed since the previous snapshot', () => {
    const prev = new Map([['total', '41'], ['squares', '[1, 4, 9]'], ['name', "'ada'"]]);
    const fields = groupedFields(vars, prev);
    const changed = fields.filter((f) => f.changed === true).map((f) => f.key);
    // total moved (41 → 42); squares and name kept their repr; every name the
    // previous snapshot did not have at all is new, so it is marked too.
    expect(changed).toEqual(['total', 'lookup', 'word', 'fib', 'Node', 'math']);
    // untouched rows and group labels never read as changes
    for (const label of fields.filter((f) => f.value === '')) expect(label.changed).toBe(false);
  });

  it('treats the first snapshot as "everything appeared just now"', () => {
    // no baseline (the block has not run yet) == the empty namespace:
    // every row is something this run created, so every row is marked
    for (const prev of [null, new Map<string, string>()]) {
      const fields = groupedFields(vars, prev);
      expect(fields.filter((f) => f.value !== '').every((f) => f.changed === true)).toBe(true);
      expect(fields.filter((f) => f.value === '').every((f) => f.changed === false)).toBe(true);
    }
  });

  it('caps a large namespace and says how many names were withheld', () => {
    const big = new Map<string, VarInfo>();
    for (let i = 0; i < 230; i++) big.set(`v${String(i).padStart(3, '0')}`, v('scalar', 'int', String(i)));
    const fields = groupedFields(big, null, { limit: 200 });
    const values = fields.filter((f) => f.value !== '');
    expect(values).toHaveLength(200);
    expect(fields[fields.length - 1]!.key).toBe('… 30 more names');
  });

  it('keeps the full repr in the tip when the helper trimmed it', () => {
    const long = 'x'.repeat(199) + '…';
    const fields = groupedFields(new Map([['s', v('scalar', 'str', long)]]), null, {
      full: new Map([['s', "'" + 'x'.repeat(400) + "'"]]),
    });
    const row = fields.find((f) => f.key === 's')!;
    expect(row.value).toBe(long);
    expect(row.tip).toContain('x'.repeat(400));
  });

  it('shows an empty repr as ∅ so an empty-string value is still visible', () => {
    const row = varRow('s', v('scalar', 'str', ''), null);
    expect(row.value).toBe('∅');
    expect(row.tip).toBe('s is a str');
  });

  it('surfaces aliasing in the sub and the object id in the tip', () => {
    const shared: VarInfo = {
      group: 'collection', type: 'list', repr: '[1, 2]', size: 2, id: '0x1f', shared: 'b',
    };
    const row = varRow('a', shared, new Map([['a', '[1, 2]']]));
    expect(row.sub).toBe('list · len 2 · 2 items · same object as b');
    expect(row.tip).toBe('a is a list — id 0x1f');
    expect(row.changed).toBe(false);

    const unique = varRow('n', v('scalar', 'int', '1'), new Map([['n', '1']]));
    expect(unique.sub).toBe('int');
    expect(unique.tip).toBe('n is a int');
    expect(unique.tip).not.toContain('id ');
  });
});

describe('flowSummary', () => {
  it('names every loop iteration count and every branch tally, in line order', () => {
    expect(flowSummary(flow({ hits: 42, loops: [[2, 5], [17, 2]], branches: [[9, [1, 0]]] }))).toBe(
      '42 lines executed · loop at line 2: 5 iterations · loop at line 17: 2 iterations · if at line 9: then 1×, else 0×',
    );
  });

  it('uses singular forms for one', () => {
    expect(flowSummary(flow({ hits: 1, loops: [[5, 1]] }))).toBe('1 line executed · loop at line 5: 1 iteration');
  });

  it('says so when nothing ran', () => {
    expect(flowSummary(flow())).toBe('no lines executed');
  });

  it('distinguishes the data budget from the line budget', () => {
    expect(flowSummary(flow({ hits: 200, dataTruncated: true }))).toBe(
      '200 lines executed · data trace stopped at the event budget',
    );
    expect(flowSummary(flow({ hits: 2000000, overflow: true }))).toBe(
      '2000000 lines executed · execution stopped at the line budget',
    );
    expect(flowSummary(flow({ hits: 2000000, dataTruncated: true, overflow: true }))).toBe(
      '2000000 lines executed · data trace stopped at the event budget · execution stopped at the line budget',
    );
  });
});

describe('traceHtml', () => {
  const source = sourceLines("squares = []\nfor n in range(1, 3):\n    squares.append(n)\nprint(squares)\n");
  const rows: TraceRow[] = [
    { line: 1, stmt: 1, hits: 1, outer: true, end: 1 },
    { line: 2, stmt: 2, hits: 3, outer: true, end: 3, loop: 2, head: true },
    { line: 3, stmt: 2, hits: 2, loop: 2, tail: true },
    { line: 4, stmt: 3, hits: 1, outer: true, end: 4 },
  ];

  it('renders one row per line in source order with its hit count and text', () => {
    const html = traceHtml(rows, source, flow({ hits: 7, loops: [[2, 2]] }));
    expect(html).toContain('<td class="py-num">1</td><td class="py-hits">1</td><td class="py-code">squares = []</td>');
    expect(html).toContain('<td class="py-num">2</td><td class="py-hits">3</td><td class="py-code">for n in range(1, 3):</td>');
    expect(html).toContain('<td class="py-num">3</td><td class="py-hits">2</td><td class="py-code">    squares.append(n)</td>');
    // the flow sentence leads the section
    expect(html.startsWith('<div class="py-flow">7 lines executed · loop at line 2: 2 iterations</div>')).toBe(true);
  });

  it('renders function-body lines exactly like top-level lines', () => {
    const html = traceHtml(
      [{ line: 2, stmt: 1, hits: 2, name: 'fib' }],
      ['def fib(n):', '    return n'],
      flow({ hits: 2 }),
    );
    expect(html).toContain('<tr class="py-row" data-line="2" data-hits="2"><td class="py-num">2</td><td class="py-hits">2</td>');
    expect(html).toContain('<td class="py-code">    return n</td>');
  });

  it('marks the failing line as failed and never also as current', () => {
    const html = traceHtml(rows, source, flow({ hits: 7 }), { current: 4, failureLine: 4 });
    const failed = html.match(/<tr class="([^"]*py-failed[^"]*)"/);
    expect(failed).not.toBeNull();
    expect(failed![1]).not.toContain('py-current');
    expect(html).not.toMatch(/class="[^"]*py-current/);
  });

  it('marks the current line when there is no failure', () => {
    const html = traceHtml(rows, source, flow({ hits: 7 }), { current: 3 });
    expect(html).toContain('<tr class="py-row py-current" data-line="3" data-hits="2"');
  });

  it('prints the exception under the table on the failing line', () => {
    const html = traceHtml(rows, source, flow({ hits: 7 }), {
      failureLine: 3,
      failure: { error: 'ValueError: <bad>', traceback: [['<module>', 3]] },
    });
    expect(html).toContain('<div class="py-fail">ValueError: &lt;bad&gt;</div>');
    expect(html).toMatch(/<tr class="py-row [^"]*py-failed/);
  });

  it('escapes the source text and the tooltip text', () => {
    const html = traceHtml([{ line: 1, stmt: 1, hits: 1, outer: true, name: 'f<' }], ['if a < b and "x":'], flow());
    expect(html).toContain('if a &lt; b and &quot;x&quot;:');
    expect(html).toContain('data-tip="statement · defines f&lt;"');
  });

  it('gives every row a data-tip only when there is something to say', () => {
    const html = traceHtml(rows, source, flow());
    expect(html).toMatch(/<tr class="[^"]*py-outer[^"]*" data-line="\d+" data-hits="\d+" data-tip="top-level statement">/);
    expect(html).toMatch(/data-tip="top-level statement · loop header · one hit per iteration of the loop at line 2"/);
    expect(html).toMatch(/data-tip="loop body's last line · one hit per pass through the loop at line 2"/);
    expect(html).toContain('<tr class="py-row" data-line="3" data-hits="2" data-tip=');
  });

  it('still shows a plain row without a role tip', () => {
    const html = traceHtml([{ line: 1, stmt: 1, hits: 0 }], ['x = 1'], flow());
    expect(html).toContain('<tr class="py-row py-unhit" data-line="1" data-hits="0"><td class="py-num">1</td><td class="py-hits">·</td>');
  });

  it('caps a source line so one minified row cannot flood the panel', () => {
    const long = 'x = "' + 'a'.repeat(300) + '"';
    const html = traceHtml([{ line: 1, stmt: 1, hits: 1 }], [long], flow({ hits: 1 }));
    expect(html).toContain('…');
    expect(html).not.toContain('a'.repeat(160));
    const events = parseEvents({
      events: [['l', 1, '<module>', 0, []]],
      truncated: false, lines: 1, elapsed_ms: 0, calls: [],
    });
    const timeline = eventsHtml(events!, [long]);
    expect(timeline).toContain('…');
    expect(timeline).not.toContain('a'.repeat(160));
  });
});

describe('tracebackRows', () => {
  it('lists frames innermost last and marks the deepest as current', () => {
    const rows = tracebackRows({ error: 'ZeroDivisionError: division by zero', traceback: [['<module>', 9], ['f', 2]] });
    expect(rows.map((r) => [r.addr, r.bytes, r.text, r.line, r.current])).toEqual([
      [9, '<module>', 'the block at line 9', 9, false],
      [2, 'f', 'f() at line 2', 2, true],
    ]);
  });
});

describe('annotationFields', () => {
  it('shows declared → observed, marking mismatches as changed rows', () => {
    const rows: AnnotationRow[] = [
      ['f(n)', 'int', 'float', false],
      ['count', 'int', 'int', true],
    ];
    const fields = annotationFields(rows);
    expect(fields.map((f) => [f.key, f.value, f.changed])).toEqual([
      ['count', 'int → int', false],
      ['f(n)', 'int → float', true],
    ]);
    expect(fields[1]!.sub).toBe('observed type does not match the annotation');
    expect(fields[1]!.tip).toContain('annotations are not enforced at run time');
  });
});

describe('progressPanel', () => {
  it('names the statement range and the fraction done', () => {
    const p = progressPanel({ from: 3, to: 4, done: 2, total: 8, live: true });
    expect(p.title).toBe('Progress · running');
    const fields = p.kind === 'fields' ? p.fields : [];
    expect(fields).toHaveLength(1);
    expect(fields[0]!.value).toBe('2/8');
    expect(fields[0]!.sub).toBe('25% · lines 3–4');
    expect(fields[0]!.changed).toBe(true);
  });

  it('reads as the last run once it is not live', () => {
    const p = progressPanel({ from: 3, to: 3, done: 2, total: 8, live: false });
    expect(p.title).toBe('Progress · last run');
    const fields = p.kind === 'fields' ? p.fields : [];
    expect(fields[0]!.sub).toBe('25% · line 3');
    expect(fields[0]!.changed).toBe(false);
  });

  it('adds lines, calls, time and the budget only when the run reported them', () => {
    const p = progressPanel({
      from: 1, to: 3, done: 1, total: 4, live: true,
      lines: 120, calls: 5, functions: 3, elapsedMs: 12.5, truncated: true, aborted: true,
    });
    const fields = p.kind === 'fields' ? p.fields : [];
    expect(fields.map((f) => f.key)).toEqual(['statements', 'lines', 'calls', 'time', 'budget']);
    const byKey = new Map(fields.map((f) => [f.key, f] as const));
    expect([byKey.get('lines')!.value, byKey.get('lines')!.sub]).toEqual(['120', 'executed · data trace stopped']);
    expect([byKey.get('calls')!.value, byKey.get('calls')!.sub]).toEqual(['5', '3 functions']);
    expect([byKey.get('time')!.value, byKey.get('time')!.sub]).toEqual(['13 ms', 'active execution']);
    expect([byKey.get('budget')!.value, byKey.get('budget')!.sub, byKey.get('budget')!.changed])
      .toEqual(['stopped', '2,000,000 lines', true]);
  });

  it('formats sub-10 ms times with one decimal and names an unknown function count', () => {
    const p = progressPanel({
      from: 1, to: 1, done: 1, total: 1, live: false,
      lines: 2, calls: 1, elapsedMs: 0.42,
    });
    const fields = p.kind === 'fields' ? p.fields : [];
    expect(fields.find((f) => f.key === 'calls')!.sub).toBe('recorded');
    expect(fields.find((f) => f.key === 'time')!.value).toBe('0.4 ms');
  });

  it('uses the untruncated wording and singular function count, and hides a clean budget', () => {
    const p = progressPanel({
      from: 1, to: 1, done: 1, total: 1, live: false,
      lines: 2, calls: 1, functions: 1, aborted: false,
    });
    const fields = p.kind === 'fields' ? p.fields : [];
    expect(fields.find((f) => f.key === 'lines')!.sub).toBe('executed');
    expect(fields.find((f) => f.key === 'calls')!.sub).toBe('1 function');
    expect(fields.some((f) => f.key === 'budget')).toBe(false);
    expect(fields.some((f) => f.key === 'time')).toBe(false);
  });

  it('reports 100% for a block with no statements', () => {
    const p = progressPanel({ from: 0, to: 0, done: 0, total: 0, live: false });
    const fields = p.kind === 'fields' ? p.fields : [];
    expect(fields[0]!.value).toBe('0/0');
    expect(fields[0]!.sub).toBe('100% · line 0');
  });
});

describe('buildPanels', () => {
  const base: XrayData = {
    source: ['x = 1'],
    trace: [{ line: 1, stmt: 1, hits: 1, outer: true, end: 1 }],
    flow: flow({ hits: 1 }),
    vars: new Map([['x', v('scalar', 'int', '1')]]),
    prevVars: new Map(),
    failure: null,
    annotations: [],
    console: '',
    running: false,
    events: null,
    results: null,
  };

  const events: EventData = {
    events: [{ kind: 'line', line: 1, fn: '<module>', depth: 0, data: [{ name: 'x', value: '1', changed: true }] }],
    truncated: false,
    lines: 1,
    elapsedMs: 1,
    calls: [['f', 1, 0.5, 0.5]],
  };

  const failure: FailureData = {
    error: 'ZeroDivisionError: division by zero',
    traceback: [['<module>', 1], ['f', 2]],
    frames: [
      { fn: '<module>', line: 1, locals: { x: v('scalar', 'int', '0') } },
      { fn: 'f', line: 2, locals: { b: v('scalar', 'int', '0'), a: v('scalar', 'int', '1') } },
    ],
    framesOmitted: 2,
  };

  const ids = (panels: Panel[]): string[] => panels.map((p) => p.id);
  const fieldsOf = (panel: Panel): Field[] => panel.kind === 'fields' ? panel.fields : [];

  it('lays the snapshot out in the contract order', () => {
    const panels = buildPanels({
      ...base,
      progress: { from: 1, to: 1, done: 1, total: 1, live: false },
      events,
      results: [[1, '1']],
      failure,
      annotations: [['x', 'int', 'int', true]],
    });
    expect(ids(panels)).toEqual([
      'py-progress', 'py-events', 'py-trace', 'py-results', 'py-traceback',
      'py-vars', 'py-locals', 'py-annotations', 'py-console',
    ]);
    expect(panels.map((p) => p.title)).toEqual([
      'Progress · last run', 'Execution · lines + data', 'Lines · hit counts',
      'Results · expression values', 'Traceback', 'Variables · grouped',
      'Locals · every frame', 'Types · declared vs observed',
      'Console · stdout + stderr',
    ]);
  });

  it('marks only the two timeline tables as non-inline', () => {
    const panels = buildPanels({ ...base, events });
    for (const panel of panels) {
      if (panel.id === 'py-events' || panel.id === 'py-trace') {
        expect(panel.kind === 'html' ? panel.inline : 'not html').toBe(false);
      } else {
        expect(panel.kind === 'html' ? panel.inline : undefined).toBeUndefined();
      }
    }
  });

  it('omits sections with nothing to say and never renders the old stack panel', () => {
    const empty: XrayData = {
      source: [], trace: null, flow: null, vars: new Map(), prevVars: null,
      failure: null, annotations: [], console: '', running: false,
      events: null, results: null,
    };
    expect(buildPanels(empty)).toEqual([
      { kind: 'console', id: 'py-console', title: 'Console · stdout + stderr', text: '' },
    ]);
    expect(ids(buildPanels(base))).toEqual(['py-trace', 'py-vars', 'py-console']);
    expect(ids(buildPanels({ ...base, events }))).toEqual(['py-events', 'py-trace', 'py-vars', 'py-console']);
    expect(ids(buildPanels({ ...base, trace: null }))).toEqual(['py-vars', 'py-console']);
    expect(ids(buildPanels({ ...base, flow: null }))).toEqual(['py-vars', 'py-console']);
  });

  it('shows the heartbeat first while a run is streaming', () => {
    const panels = buildPanels({
      ...base,
      running: true,
      progress: { from: 1, to: 1, done: 1, total: 3, live: true },
    });
    expect(ids(panels)[0]).toBe('py-progress');
    expect(panels[0]!.title).toBe('Progress · running');
  });

  it('passes the failure to the traceback panel and the timeline', () => {
    const onLineOne: FailureData = { ...failure, traceback: [['<module>', 1]] };
    const panels = buildPanels({ ...base, failure: onLineOne, events });
    const traceback = panels.find((p) => p.id === 'py-traceback')!;
    expect(traceback.kind === 'listing' ? traceback.tip : '').toBe('ZeroDivisionError: division by zero');
    expect(traceback.kind === 'listing' ? traceback.rows.map((r) => r.current) : []).toEqual([true]);
    const trace = panels.find((p) => p.id === 'py-trace')!;
    expect(trace.kind === 'html' ? trace.html : '').toContain('<div class="py-fail">ZeroDivisionError: division by zero</div>');
    expect(trace.kind === 'html' ? trace.html : '').toMatch(/<tr class="py-row[^"]*py-failed/);
  });

  it('renders expression results as one row per line, in source order', () => {
    const panels = buildPanels({ ...base, results: [[3, '[1, 4]'], [5, "'ok'"]] });
    const results = panels.find((p) => p.id === 'py-results')!;
    expect(results.title).toBe('Results · expression values');
    expect(fieldsOf(results).map((f) => [f.key, f.value, f.sub])).toEqual([
      ['line 3', '[1, 4]', 'expression statement value'],
      ['line 5', "'ok'", 'expression statement value'],
    ]);
    expect(ids(buildPanels({ ...base, results: [] }))).toEqual(['py-trace', 'py-vars', 'py-console']);
  });

  it('lists every failing frame, innermost last, with its locals and omitted-frame note', () => {
    const panels = buildPanels({ ...base, failure, vars: new Map() });
    const locals = panels.find((p) => p.id === 'py-locals')!;
    expect(locals.title).toBe('Locals · every frame');
    const fields = fieldsOf(locals);
    expect(fields.map((f) => f.key)).toEqual([
      '<module>() · line 1', 'x',
      'f() · line 2', 'a', 'b',
      '… 2 more frames',
    ]);
    expect(fields.filter((f) => f.value !== '').every((f) => f.changed === false)).toBe(true);
    expect(fields[1]!.sub).toBe('int');
    expect(fields[0]!.tip).toBe('locals captured in the block at line 1');
    expect(fields[2]!.tip).toBe('locals captured in f() at line 2');
  });

  it('uses the singular frame note and keeps aliasing inside a frame', () => {
    const shared = new Map([['a', v('collection', 'list', '[1]', 1)]]);
    const a = shared.get('a')!;
    const failureOne: FailureData = {
      error: 'boom',
      traceback: [['f', 2]],
      frames: [{
        fn: 'f',
        line: 2,
        locals: { a: { ...a, id: '0x2', shared: 'b' } },
      }],
      framesOmitted: 1,
    };
    const fields = fieldsOf(buildPanels({ ...base, failure: failureOne, vars: new Map() })
      .find((p) => p.id === 'py-locals')!);
    expect(fields[fields.length - 1]!.key).toBe('… 1 more frame');
    expect(fields.find((f) => f.key === 'a')!.sub).toBe('list · len 1 · 1 item · same object as b');
  });

  it('keeps a row shape the generic panel renderer understands', () => {
    const panels = buildPanels(base);
    const fields = panels.find((p) => p.kind === 'fields')!;
    const vars = fields.kind === 'fields' ? fields.fields : [];
    for (const f of vars) {
      const typed: Field = f;
      expect(typeof typed.key).toBe('string');
      expect(typeof typed.value).toBe('string');
      expect(typed.sub === undefined || typeof typed.sub === 'string').toBe(true);
    }
  });
});

describe('escapeHtml / sourceLines', () => {
  it('escapes the four HTML-significant characters', () => {
    expect(escapeHtml(`<a href="x">&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;\'&lt;/a&gt;');
  });

  it('counts lines exactly as Python does (no phantom trailing line)', () => {
    expect(sourceLines('a = 1\nb = 2\n')).toEqual(['a = 1', 'b = 2']);
    expect(sourceLines('a = 1\n\nb = 2')).toEqual(['a = 1', '', 'b = 2']);
    expect(sourceLines('')).toEqual([]);
  });
});
