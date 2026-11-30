// xray.ts — pure panel-building logic for the python kernel.
//
// Everything here takes plain data (the JSON payloads the Python helper
// returns) and produces `Panel[]` / strings. Nothing touches Pyodide, the
// DOM or globals, so `test/panel.test.ts` asserts every rule by construction
// on fixed inputs — the tests are honest unit tests of the render logic, and
// `test/toolkit.test.ts` separately checks the Python that feeds it.
//
// The event timeline and the coverage table are one contract:
//   * raw event arrays (tk_events) are validated and flattened by
//     `parseEvents`, never rendered straight from the JSON;
//   * every row hook (`py-line`, `py-call`, `py-data`, `py-chip`, …) is
//     stable so the stylesheet can decorate it without knowing the content.
//
// Contract reminder (packages/core/src/panel.ts): a `fields` row renders as
//   key (bold) … value (right, margin-left:auto) / sub (own line, 65%)
// with a 2px left rule when `changed`. Listing rows render addr · bytes ·
// text; `line` + `current` give the block runtime its editor decoration.

import type { Field, ListingRow, Panel } from './types';

// ─── the shapes the Python helper returns ──────────────────────────────────

/** The `meta` object of one `lw_trace()` row — the row's flow role. */
export interface TraceMeta {
  line: number;
  stmt: number;
  hits: number;
  end?: number;
  outer?: boolean;
  loop?: number;
  head?: boolean;
  gate?: boolean;
  tail?: boolean;
  branch?: number;
  then?: boolean;
  else?: boolean;
  name?: string;
}

/** The flat row the panel renders: the helper's [line, stmt, hits, meta]
 *  arrays folded into one object (see `flattenTrace`). */
export interface TraceRow extends TraceMeta {
  /** The line begins a top-level statement. */
  outer?: boolean;
  /** The loop statement this line belongs to. */
  loop?: number;
  head?: boolean;
  gate?: boolean;
  tail?: boolean;
  /** The `if` statement this line's arm belongs to. */
  branch?: number;
  then?: boolean;
  else?: boolean;
  /** A def/class name, for the row's tip. */
  name?: string;
}

/** `lw_snapshot()` / `lw_events()` locals: name → grouped variable data. */
export interface VarInfo {
  group: 'scalar' | 'collection' | 'class' | 'function' | 'module';
  type: string;
  repr: string;
  size: number | null;
  /** `id()` of the object, when the engine supplies it. */
  id?: string;
  /** Another name that is the same object, for mutable/custom values. */
  shared?: string;
}

/** `lw_flow()`: loop trip counts and branch tallies observed by the hook. */
export interface FlowData {
  /** LINE events counted, including those beyond the data budget. */
  hits: number;
  /** The line budget stopped execution (2,000,000 LINE events). */
  overflow: boolean;
  /** The event/value budget stopped the data trace. */
  dataTruncated: boolean;
  /** [loop line, iterations run]. */
  loops: [number, number][];
  /** [if line, [then count, else count]]. */
  branches: [number, [number, number]][];
}

/** `lw_annotations()`: [label, declared, observed, ok]. */
export type AnnotationRow = [string, string, string, boolean];

/** One frame in the failure story: its name, line and captured locals. */
export interface FailureFrame {
  fn: string;
  line: number;
  locals: Record<string, VarInfo>;
}

/** `lw_fail_exc()`: the failure story. */
export interface FailureData {
  error: string;
  traceback: [string, number][];
  /** The formatted traceback (the lesson's frames only, source lines
   *  included) as the console prints it. */
  text?: string;
  /** Every frame's locals, outermost first, innermost last. */
  frames?: FailureFrame[];
  /** Frames elided from the middle of a deep recursion. */
  framesOmitted?: number;
  /** `exit(0)` etc. when the program ended through SystemExit. */
  exit?: string | null;
}

/** One validated row of the execution timeline. */
export type EventRow =
  | { kind: 'line'; line: number; fn: string; depth: number; data: { name: string; value: string; changed: boolean }[] }
  | { kind: 'call'; line: number; fn: string; depth: number; args: { name: string; value: string }[] }
  | { kind: 'return'; line: number; fn: string; depth: number; value: string }
  | { kind: 'yield'; line: number; fn: string; depth: number; value: string }
  | { kind: 'resume'; line: number; fn: string; depth: number }
  | { kind: 'exception'; line: number; fn: string; depth: number; error: string };

/** The validated timeline plus the run's totals and call aggregates. */
export interface EventData {
  events: EventRow[];
  truncated: boolean;
  /** Total LINE events, including ones beyond the data budget. */
  lines: number;
  elapsedMs: number;
  /** [function, calls, self ms, max self ms]. */
  calls: [string, number, number, number][];
}

/** The raw `lw_events()` JSON: compact arrays, validated by `parseEvents`. */
export interface RawEventData {
  events: readonly (readonly [string, number, string, number, unknown])[];
  truncated: boolean;
  lines: number;
  elapsed_ms: number;
  calls: readonly (readonly [string, number, number, number])[];
}

type RawChip = { name: string; value: string; changed?: boolean };

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Validate one `[name, repr, changed?]` list; null when the payload is not
 *  the shape the engine promised. */
function parsePairs(value: unknown, withChanged: boolean): RawChip[] | null {
  if (!Array.isArray(value)) return null;
  const pairs: RawChip[] = [];
  for (const item of value) {
    if (!Array.isArray(item) || typeof item[0] !== 'string' || typeof item[1] !== 'string') return null;
    pairs.push(withChanged
      ? { name: item[0], value: item[1], changed: Boolean(item[2]) }
      : { name: item[0], value: item[1] });
  }
  return pairs;
}

function parseCalls(raw: readonly (readonly [string, number, number, number])[] | undefined): [string, number, number, number][] {
  const calls: [string, number, number, number][] = [];
  if (!Array.isArray(raw)) return calls;
  for (const call of raw) {
    if (!Array.isArray(call) || call.length < 4) continue;
    const [fn, count, self, max] = call;
    if (typeof fn !== 'string' || !isFiniteNumber(count) || !isFiniteNumber(self) || !isFiniteNumber(max)) continue;
    calls.push([fn, count, self, max]);
  }
  return calls;
}

/**
 * Validate the compact `lw_events()` arrays into the timeline the panel
 * renders. Malformed rows are dropped rather than half-rendered: the panel
 * is deliberately ignorant of unknown future event kinds.
 */
export function parseEvents(raw: RawEventData | null): EventData | null {
  if (raw === null) return null;
  const events: EventRow[] = [];
  for (const event of Array.isArray(raw.events) ? raw.events : []) {
    if (!Array.isArray(event) || event.length < 4) continue;
    const [kind, line, fn, depth] = event;
    if (typeof kind !== 'string' || !isFiniteNumber(line) || typeof fn !== 'string' || !isFiniteNumber(depth)) continue;
    switch (kind) {
      case 'l': {
        const pairs = parsePairs(event[4], true);
        if (pairs === null) continue;
        events.push({
          kind: 'line', line, fn, depth,
          data: pairs.map((p) => ({ name: p.name, value: p.value, changed: p.changed === true })),
        });
        continue;
      }
      case 'c': {
        const pairs = parsePairs(event[4], false);
        if (pairs === null) continue;
        events.push({
          kind: 'call', line, fn, depth,
          args: pairs.map((p) => ({ name: p.name, value: p.value })),
        });
        continue;
      }
      case 'r':
        if (typeof event[4] === 'string') events.push({ kind: 'return', line, fn, depth, value: event[4] });
        continue;
      case 'y':
        if (typeof event[4] === 'string') events.push({ kind: 'yield', line, fn, depth, value: event[4] });
        continue;
      case 's':
        events.push({ kind: 'resume', line, fn, depth });
        continue;
      case 'e':
        if (typeof event[4] === 'string') events.push({ kind: 'exception', line, fn, depth, error: event[4] });
        continue;
      default:
        // Unknown kind: a newer engine may add one; never guess at it.
        continue;
    }
  }
  return {
    events,
    truncated: raw.truncated === true,
    lines: isFiniteNumber(raw.lines) ? raw.lines : 0,
    elapsedMs: isFiniteNumber(raw.elapsed_ms) ? raw.elapsed_ms : 0,
    calls: parseCalls(raw.calls),
  };
}

// ─── trace rendering ───────────────────────────────────────────────────────

const MAX_TRACE_ROWS = 400;
const MAX_EVENT_ROWS = 400;
/** A panel row never carries a whole minified line: the editor has it. */
const MAX_CODE_CHARS = 160;

export function codeText(source: readonly string[], line: number): string {
  const text = source[line - 1] ?? '';
  return text.length <= MAX_CODE_CHARS ? text : text.slice(0, MAX_CODE_CHARS - 1) + '…';
}
const MAX_EVENT_DEPTH = 6;

/**
 * `lw_trace()` returns parallel arrays per row — [line, stmt, hits, meta] —
 * which keeps the JSON compact; the panels want one flat object per row.
 * Rows are returned in the helper's order (source order).
 */
export function flattenTrace(raw: readonly (readonly [number, number, number, TraceMeta | null])[]): TraceRow[] {
  return raw.map(([line, stmt, hits, meta]) => ({
    ...(meta ?? {}),
    line,
    stmt,
    hits,
  }));
}

function rowTip(row: TraceRow): string {
  const parts: string[] = [];
  if (row.outer === true) {
    parts.push(row.name !== undefined && row.name !== ''
      ? `statement · defines ${row.name}`
      : 'top-level statement');
  }
  if (row.loop !== undefined) {
    if (row.gate === true) parts.push(`loop test at line ${row.loop}`);
    if (row.head === true) parts.push(`loop header · one hit per iteration of the loop at line ${row.loop}`);
    if (row.tail === true) parts.push(`loop body's last line · one hit per pass through the loop at line ${row.loop}`);
  }
  if (row.branch !== undefined) {
    if (row.then === true) parts.push(`then-arm of the if at line ${row.branch}`);
    if (row.else === true) parts.push(`else-arm of the if at line ${row.branch}`);
  }
  return parts.join(' · ');
}

/**
 * The "Flow" summary, as one human sentence per fact (the panel's bytes
 * column stays free). Deterministic: loops and branches are listed in line
 * order, counts are integers.
 */
export function flowSummary(flow: FlowData): string {
  if (
    flow.hits === 0
    && flow.loops.length === 0
    && flow.branches.length === 0
    && !flow.dataTruncated
    && !flow.overflow
  ) {
    return 'no lines executed';
  }
  const parts: string[] = [`${flow.hits} line${flow.hits === 1 ? '' : 's'} executed`];
  for (const [line, trips] of flow.loops) {
    parts.push(`loop at line ${line}: ${trips} iteration${trips === 1 ? '' : 's'}`);
  }
  for (const [line, arms] of flow.branches) {
    parts.push(`if at line ${line}: then ${arms[0]}×, else ${arms[1]}×`);
  }
  if (flow.dataTruncated) parts.push('data trace stopped at the event budget');
  if (flow.overflow) parts.push('execution stopped at the line budget');
  return parts.join(' · ');
}

/** The trace table plus the flow summary, as one `html` panel section. */
export function traceHtml(
  rows: readonly TraceRow[],
  source: readonly string[],
  flow: FlowData,
  opts: { current?: number; failureLine?: number; failure?: FailureData | null } = {},
): string {
  const failure = opts.failure ?? null;
  const esc = escapeHtml;
  const body: string[] = [];
  body.push(`<div class="py-flow">${esc(flowSummary(flow))}</div>`);
  body.push('<table class="py-trace">');
  let shown = 0;
  for (const row of rows) {
    if (shown >= MAX_TRACE_ROWS) {
      body.push(`<tr><td colspan="3" class="py-more">… ${rows.length - shown} more lines</td></tr>`);
      break;
    }
    const cls: string[] = ['py-row'];
    if (row.hits === 0) cls.push('py-unhit');
    if (opts.failureLine === row.line) cls.push('py-failed');
    else if (opts.current === row.line) cls.push('py-current');
    if (row.outer === true) cls.push('py-outer');
    const hits = row.hits === 0 ? '·' : String(row.hits);
    const text = esc(codeText(source, row.line));
    const tip = rowTip(row);
    const tipAttr = tip === '' ? '' : ` data-tip="${esc(tip)}"`;
    body.push(
      `<tr class="${cls.join(' ')}" data-line="${row.line}" data-hits="${row.hits}"${tipAttr}>` +
      `<td class="py-num">${row.line}</td>` +
      `<td class="py-hits">${hits}</td>` +
      `<td class="py-code">${text}</td>` +
      '</tr>',
    );
    shown++;
  }
  body.push('</table>');
  if (failure !== null) {
    body.push(`<div class="py-fail">${esc(failure.error)}</div>`);
  }
  return body.join('');
}

// ─── event timeline ────────────────────────────────────────────────────────

function depthClass(depth: number): string {
  const level = Math.max(0, Math.min(MAX_EVENT_DEPTH, Math.trunc(depth)));
  return `py-depth-${level}`;
}

function eventRow(
  event: EventRow,
  source: readonly string[],
  failureLine: number | undefined,
  esc: (text: string) => string,
): string {
  const depth = depthClass(event.depth);
  switch (event.kind) {
    case 'line': {
      const cls = ['py-line', depth];
      if (failureLine !== undefined && event.line === failureLine) cls.push('py-failed');
      const chips = event.data.map((chip) =>
        `<span class="py-chip${chip.changed ? ' py-chg' : ''}">` +
        `<span class="py-name">${esc(chip.name)}</span> = <span class="py-val">${esc(chip.value)}</span>` +
        '</span>').join('');
      return `<tr class="${cls.join(' ')}" data-kind="line" data-line="${event.line}">` +
        `<td class="py-num">${event.line}</td>` +
        `<td class="py-code">${esc(codeText(source, event.line))}</td>` +
        `<td class="py-data">${chips}</td>` +
        '</tr>';
    }
    case 'call': {
      const args = event.args.map((arg) => `${esc(arg.name)}=${esc(arg.value)}`).join(', ');
      return `<tr class="py-call ${depth}" data-kind="call" data-line="${event.line}">` +
        `<td class="py-num">${event.line}</td>` +
        `<td class="py-code" colspan="2">→ ${esc(event.fn)}(${args})</td>` +
        '</tr>';
    }
    case 'return':
      return `<tr class="py-ret ${depth}" data-kind="return" data-line="${event.line}">` +
        `<td class="py-num">${event.line}</td>` +
        `<td class="py-code" colspan="2">← ${esc(event.fn)} → ${esc(event.value)}</td>` +
        '</tr>';
    case 'yield':
      return `<tr class="py-yield ${depth}" data-kind="yield" data-line="${event.line}">` +
        `<td class="py-num">${event.line}</td>` +
        `<td class="py-code" colspan="2">⇢ ${esc(event.fn)} yielded ${esc(event.value)}</td>` +
        '</tr>';
    case 'exception':
      return `<tr class="py-exc ${depth} py-failed" data-kind="exception" data-line="${event.line}">` +
        `<td class="py-num">${event.line}</td>` +
        `<td class="py-code" colspan="2">✗ ${esc(event.error)}</td>` +
        '</tr>';
    case 'resume':
      return '';
  }
}

/**
 * The execution timeline: one row per event, source line in the first
 * column, line values as chips in the third. Resume rows are bookkeeping
 * (they carry no source position of their own) and are skipped.
 */
export function eventsHtml(d: EventData, source: readonly string[], failureLine?: number): string {
  const esc = escapeHtml;
  const rows = d.events.filter((event) => event.kind !== 'resume');
  const shown = rows.slice(0, MAX_EVENT_ROWS);
  const body: string[] = [];
  body.push(`<div class="py-flow">${esc(flowSummary({
    hits: d.lines,
    overflow: false,
    dataTruncated: d.truncated,
    loops: [],
    branches: [],
  }))}</div>`);
  body.push('<table class="py-trace py-events"><tbody>');
  for (const event of shown) body.push(eventRow(event, source, failureLine, esc));
  if (rows.length > shown.length) {
    body.push(
      `<tr class="py-more"><td colspan="3">… ${rows.length - shown.length} more events recorded · ${d.lines} lines executed</td></tr>`,
    );
  }
  body.push('</tbody></table>');
  if (d.truncated) body.push('<div class="py-more">data trace stopped at the event budget</div>');
  return body.join('');
}

// ─── variables ─────────────────────────────────────────────────────────────

const GROUP_ORDER: readonly VarInfo['group'][] = [
  'scalar', 'collection', 'function', 'class', 'module',
];

const GROUP_LABEL: Record<VarInfo['group'], string> = {
  scalar: 'scalars',
  collection: 'collections',
  function: 'functions',
  class: 'classes',
  module: 'modules-imported',
};

/** Deterministic name order: Python's `sorted()` semantics (code units). */
export function orderedNames(names: readonly string[]): string[] {
  const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return [...names].sort(byCodeUnit);
}

/**
 * One `fields` row per variable. `value` = repr (the helper caps it at 200
 * chars with a single '…', and the full repr goes in `tip`); `sub` carries
 * the type and, for collections, the length and a short summary.
 */
export function varRow(
  name: string,
  info: VarInfo,
  baseline: ReadonlyMap<string, string> | null,
  full?: string,
): Field {
  // A row is marked when its repr differs from the baseline the caller
  // diffed against (the helper's previous snapshot; the empty namespace
  // before a block's first run — so a fresh block marks everything it
  // defines, and a re-run marks only what moved).
  const before = baseline === null ? undefined : baseline.get(name);
  const tipParts: string[] = [];
  if (full !== undefined && full !== info.repr) tipParts.push(full);
  tipParts.push(`${name} is a ${info.type}`);
  if (info.id !== undefined && info.id !== '') tipParts.push(`id ${info.id}`);
  return {
    key: name,
    value: info.repr === '' ? '∅' : info.repr,
    sub: subText(info),
    changed: before !== info.repr,
    tip: tipParts.join(' — '),
  };
}

function subText(info: VarInfo): string {
  const base = info.group === 'collection' && info.size !== null
    ? `${info.type} · len ${info.size} · ${collectionSummary(info)}`
    : info.type;
  if (info.shared === undefined || info.shared === '') return base;
  return `${base} · same object as ${info.shared}`;
}

/** Item noun for a collection type, singular and plural. */
function itemNoun(type: string): [string, string] {
  switch (type) {
    case 'dict': return ['key', 'keys'];
    case 'str': return ['char', 'chars'];
    case 'bytes':
    case 'bytearray': return ['byte', 'bytes'];
    default: return ['item', 'items'];
  }
}

function collectionSummary(info: VarInfo): string {
  const n = info.size ?? 0;
  const [one, many] = itemNoun(info.type);
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/** Rows grouped in panel order: group label rows first, then its members. */
export function groupedFields(
  vars: ReadonlyMap<string, VarInfo>,
  prev: ReadonlyMap<string, string> | null,
  opts: { limit?: number; full?: ReadonlyMap<string, string> } = {},
): Field[] {
  const limit = opts.limit ?? 200;
  // `null` means "the block has not run yet": the empty namespace is the
  // baseline, so everything the first snapshot holds reads as its result.
  const baseline: ReadonlyMap<string, string> = prev ?? new Map();
  const rows: Field[] = [];
  const names = orderedNames([...vars.keys()]);
  let count = 0;
  for (const group of GROUP_ORDER) {
    const members = names.filter((n) => vars.get(n)!.group === group);
    if (members.length === 0) continue;
    rows.push({
      key: `${GROUP_LABEL[group]} · ${members.length}`,
      value: '',
      sub: '',
      changed: false,
      tip: '',
    });
    for (const name of members) {
      if (count >= limit) {
        rows.push({ key: `… ${names.length - count} more names`, value: '', sub: '', changed: false });
        return rows;
      }
      rows.push(varRow(name, vars.get(name)!, baseline, opts.full?.get(name)));
      count++;
    }
  }
  return rows;
}

// ─── failures ──────────────────────────────────────────────────────────────

/** The traceback as listing rows, innermost frame marked current. */
export function tracebackRows(failure: FailureData): ListingRow[] {
  return failure.traceback.map(([fn, line], i) => ({
    addr: line,
    bytes: fn,
    text: `${fn === '<module>' ? 'the block' : fn + '()'} at line ${line}`,
    line,
    current: i === failure.traceback.length - 1,
  }));
}

/** One header per frame, then that frame's locals sorted by name. Frames
 *  arrive outermost first; the innermost (the raising frame) is last. */
function localFields(failure: FailureData): Field[] {
  const fields: Field[] = [];
  for (const frame of failure.frames ?? []) {
    fields.push({
      key: `${frame.fn}() · line ${frame.line}`,
      value: '',
      sub: '',
      changed: false,
      tip: frame.fn === '<module>'
        ? `locals captured in the block at line ${frame.line}`
        : `locals captured in ${frame.fn}() at line ${frame.line}`,
    });
    for (const name of orderedNames(Object.keys(frame.locals))) {
      const info = frame.locals[name]!;
      // A frame's locals are a snapshot, not a diff: their own reprs are the
      // baseline, so every row reads as unmarked.
      fields.push(varRow(name, info, new Map([[name, info.repr]])));
    }
  }
  const omitted = failure.framesOmitted ?? 0;
  if (omitted > 0) {
    fields.push({
      key: `… ${omitted} more frame${omitted === 1 ? '' : 's'}`,
      value: '',
      sub: '',
      changed: false,
    });
  }
  return fields;
}

// ─── annotations ───────────────────────────────────────────────────────────

/** One row per declared annotation: declared vs observed, mismatches marked. */
export function annotationFields(rows: readonly AnnotationRow[]): Field[] {
  return sortAnnotationRows(rows).map(([label, declared, observed, ok]) => ({
    key: label,
    value: `${declared} → ${observed}`,
    sub: ok ? 'observed matches' : 'observed type does not match the annotation',
    changed: !ok,
    tip: ok
      ? `${label} is annotated ${declared}; every observed value had that type`
      : `${label} is annotated ${declared} but ${observed} was seen — annotations are not enforced at run time`,
  }));
}

function sortAnnotationRows(rows: readonly AnnotationRow[]): AnnotationRow[] {
  return [...rows].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

// ─── panel assembly ────────────────────────────────────────────────────────

/** What a run or step has done so far — the progress heartbeat. */
export interface Progress {
  /** 1-based, inclusive range of the statement that just ran. */
  from: number;
  to: number;
  /** Statements finished so far, and how many the block has. */
  done: number;
  total: number;
  /** True while the run is still going (live snapshots). */
  live: boolean;
  /** Executed LINE events, when the engine has reported them. */
  lines?: number;
  /** Calls the run made. */
  calls?: number;
  /** Distinct functions those calls reached. */
  functions?: number;
  /** Wall time spent executing, in milliseconds. */
  elapsedMs?: number;
  /** The event/value budget stopped the data trace. */
  truncated?: boolean;
  /** The line budget aborted the run. */
  aborted?: boolean;
}

export interface XrayData {
  source: readonly string[];
  trace: readonly TraceRow[] | null;
  flow: FlowData | null;
  vars: ReadonlyMap<string, VarInfo>;
  prevVars: ReadonlyMap<string, string> | null;
  failure: FailureData | null;
  annotations: readonly AnnotationRow[];
  console: string;
  running: boolean;
  /** Present while a run/step stream is reporting; null at rest. */
  progress?: Progress | null;
  /** The validated execution timeline, when the run recorded events. */
  events?: EventData | null;
  /** Expression-statement values: [line, repr]. */
  results?: readonly [number, string][] | null;
  /** The trace-hook mechanism the engine used ('monitoring' | 'settrace'). */
  hook?: string | null;
}

/** The whole under-the-hood snapshot, in reading order. */
export function buildPanels(d: XrayData): Panel[] {
  const panels: Panel[] = [];
  if (d.progress !== null && d.progress !== undefined) {
    panels.push(progressPanel(d.progress));
  }

  const failureLine = d.failure !== null
    ? d.failure.traceback[d.failure.traceback.length - 1]?.[1]
    : undefined;

  if (d.events !== null && d.events !== undefined) {
    panels.push({
      kind: 'html',
      id: 'py-events',
      title: 'Execution · lines + data',
      inline: false,
      tip: 'Every line, call, return and yield this block reached, in order; the chips are the values after that line ran.',
      html: eventsHtml(d.events, d.source, failureLine),
    });
  }
  if (d.trace !== null && d.flow !== null) {
    panels.push({
      kind: 'html',
      id: 'py-trace',
      title: 'Lines · hit counts',
      inline: false,
      tip: 'One row per source line, in order; the middle column counts executions. Rows never reached show ·.',
      html: traceHtml(d.trace, d.source, d.flow, {
        current: failureLine,
        failureLine,
        failure: d.failure,
      }),
    });
  }
  if (d.results !== null && d.results !== undefined && d.results.length > 0) {
    panels.push({
      kind: 'fields',
      id: 'py-results',
      title: 'Results · expression values',
      tip: 'The value each expression statement produced, in source order.',
      fields: d.results.map(([line, repr]) => ({
        key: `line ${line}`,
        value: repr === '' ? '∅' : repr,
        sub: 'expression statement value',
        changed: false,
      })),
    });
  }
  if (d.failure !== null) {
    panels.push({
      kind: 'listing',
      id: 'py-traceback',
      title: 'Traceback',
      tip: d.failure.error,
      rows: tracebackRows(d.failure),
    });
  }
  if (d.vars.size > 0) {
    panels.push({
      kind: 'fields',
      id: 'py-vars',
      title: 'Variables · grouped',
      tip: 'The block namespace, grouped; a marked row changed since the last snapshot.',
      fields: groupedFields(d.vars, d.prevVars),
    });
  }
  if (d.failure !== null && (d.failure.frames?.length ?? 0) > 0) {
    panels.push({
      kind: 'fields',
      id: 'py-locals',
      title: 'Locals · every frame',
      tip: 'Each frame\'s locals at the moment of the exception, outermost first.',
      fields: localFields(d.failure),
    });
  }
  if (d.annotations.length > 0) {
    panels.push({
      kind: 'fields',
      id: 'py-annotations',
      title: 'Types · declared vs observed',
      tip: 'Annotations are hints: the observed column is what the run actually used.',
      fields: annotationFields(d.annotations),
    });
  }
  panels.push({
    kind: 'console',
    id: 'py-console',
    title: 'Console · stdout + stderr',
    text: d.console,
  });
  return panels;
}

/**
 * The heartbeat: which statements the run has covered, and how far along the
 * block it is. A fields panel rather than a second console — the console is
 * the program's own output and must stay copyable verbatim.
 */
export function progressPanel(p: Progress): Panel {
  const percent = p.total === 0 ? 100 : Math.round((p.done / p.total) * 100);
  const where = p.from === p.to ? `line ${p.from}` : `lines ${p.from}–${p.to}`;
  const fields: Field[] = [
    {
      key: 'statements',
      value: `${Math.min(p.done, p.total)}/${p.total}`,
      sub: `${percent}% · ${where}`,
      changed: p.live,
    },
  ];
  if (p.lines !== undefined) {
    fields.push({
      key: 'lines',
      value: String(p.lines),
      sub: p.truncated === true ? 'executed · data trace stopped' : 'executed',
      changed: false,
    });
  }
  if (p.calls !== undefined) {
    fields.push({
      key: 'calls',
      value: String(p.calls),
      sub: p.functions === undefined
        ? 'recorded'
        : `${p.functions} function${p.functions === 1 ? '' : 's'}`,
      changed: false,
    });
  }
  if (p.elapsedMs !== undefined) {
    fields.push({
      key: 'time',
      value: p.elapsedMs >= 10
        ? `${Math.round(p.elapsedMs)} ms`
        : `${p.elapsedMs.toFixed(1)} ms`,
      sub: 'active execution',
      changed: false,
    });
  }
  if (p.aborted === true) {
    fields.push({
      key: 'budget',
      value: 'stopped',
      sub: '2,000,000 lines',
      changed: true,
    });
  }
  return {
    kind: 'fields',
    id: 'py-progress',
    title: p.live ? 'Progress · running' : 'Progress · last run',
    tip: 'Top-level statements the run covered; the timeline below says what each one did.',
    fields,
  };
}

// ─── helpers ───────────────────────────────────────────────────────────────

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Split a source into its lines exactly as Python counts them. */
export function sourceLines(src: string): string[] {
  const lines = src.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((l) => l.replace(/\r$/, ''));
}
