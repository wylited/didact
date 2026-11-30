// Session: one executable python block over the shared Pyodide engine.
//
// Semantics kept from the original kernel:
//  - Fresh namespace per session: each block execs in its own dict, so state
//    never carries between blocks — and load() recreates the dict, so
//    re-running a block starts from an empty slate.
//  - load(src) is a compile() gate: CPython's own SyntaxError, with
//    CPython's own line number, is surfaced verbatim. Engine-boot failures
//    surface as line-less load failures.
//  - stdout/stderr are captured via setStdout/setStderr `write` handlers —
//    every chunk verbatim, in write order — then flushed and reset at run
//    end, so an unflushed tail neither vanishes nor leaks into the next
//    session's console over the shared engine.
//
// The x-ray model (the engine side is toolkit.py):
//  - the block is compiled once, whole, into statement tables; the engine
//    hook (sys.monitoring, with sys.settrace as the fallback) counts every
//    executed lesson line and records the event timeline, flow and calls;
//  - run() executes the top-level statements from the cursor as one engine
//    job, so a failure keeps the statements that already ran and a second
//    Run continues from where the first stopped;
//  - step() executes exactly one top-level statement and reports
//    pausedAt = the next statement's first source line;
//  - a program error or exit is engine data (lw_fail_exc), never a JS
//    exception: the failure story keeps the lesson traceback, the frames
//    and every frame's locals.
//
// The panels are built by xray.ts: progress, the event timeline with its
// flow header, expression results, the traceback, grouped variables, every
// frame's locals and declared-vs-observed annotations.

import type { PyodideInterface } from 'pyodide';
import type { PyProxy } from 'pyodide/ffi';
import { loadEngine, serialized } from './vendor';
import { TOOLKIT_SOURCE } from './toolkit';
import {
  buildPanels,
  parseEvents,
  type AnnotationRow,
  type EventData,
  type FailureData,
  type FlowData,
  type Progress,
  type RawEventData,
  type VarInfo,
} from './xray';
import type { LoadResult, Panel, RunResult, Session } from './types';

/** One top-level statement: its source text and line range. */
export interface Statement {
  /** The statement's source, dedented by the helper (null: not runnable). */
  text: string | null;
  first: number;
  last: number;
}

/** `lw_trace()` row: [line, statement number, hits, meta]. The session only
 *  needs statement/hit counts (progress after a failure); the panel does not
 *  render a hit-count table. */
type RawTrace = readonly (readonly [number, number, number, unknown])[];

/** The helper's failure story, before its snake_case keys are decoded. */
interface RawFailure {
  error?: string;
  traceback?: [string, number][];
  text?: string;
  frames?: FailureData['frames'];
  framesOmitted?: number;
  frames_omitted?: number;
  exit?: string | null;
}

/** `lw_flow()` as the helper emits it (the panel API is camelCase). */
interface RawFlow {
  hits?: number;
  overflow?: boolean;
  dataTruncated?: boolean;
  data_truncated?: boolean;
  loops?: [number, number][];
  branches?: [number, [number, number]][];
}

/** Engines that have the `lw_*` helper installed. */
const helperReady = new WeakSet<object>();

/** Each engine's one compiled block: session src by engine object. The
 *  helper keeps a single compiled block, so a session that runs after
 *  another session loaded (or after a different engine booted) must
 *  recompile its own source first. */
const compiledSource = new WeakMap<object, string>();

export class PythonSession implements Session {
  private readonly engine: () => Promise<PyodideInterface>;
  private py: PyodideInterface | null = null;
  private ns: PyProxy | null = null;
  private src: string | null = null;
  private out: string[] = [];
  private statements: Statement[] = [];
  private rawEvents: RawEventData | null = null;
  private trace: RawTrace | null = null;
  private flow: FlowData | null = null;
  private vars: Map<string, VarInfo> = new Map();
  /** The reprs the `changed` marks diff against (null = nothing changed). */
  private prevVars: Map<string, string> | null = null;
  private failure: FailureData | null = null;
  /** `exit(0)` etc. after a clean SystemExit (no failure, no traceback). */
  private exit: string | null = null;
  private annotations: AnnotationRow[] = [];
  private results: [number, string][] | null = null;
  /** 0-based index of the next top-level statement to execute. */
  private cursor = 0;
  /** True when the helper's run state has been zeroed for this cursor. */
  private started = false;
  /** Bumped by reset()/dispose(): a live run stops at its next boundary. */
  private epoch = 0;

  constructor(engine: () => Promise<PyodideInterface> = loadEngine) {
    this.engine = engine;
  }

  // -- load / resume -------------------------------------------------------

  async load(src: string): Promise<LoadResult> {
    return this.prepare(src, false);
  }

  /** Continue the live namespace with another block (`:session <name>`). */
  async resume(src: string): Promise<LoadResult> {
    return this.prepare(src, true);
  }

  /**
   * The shared load path. `keepState` keeps the namespace, so an org
   * `:session` block sees the definitions and data of earlier blocks.
   * Every call resets the per-block run state (console, cursor, events,
   * results, failure story), so the next run shows only this block.
   */
  private async prepare(src: string, keepState: boolean): Promise<LoadResult> {
    let py: PyodideInterface;
    try {
      py = await this.engine();
    } catch (e) {
      this.clearBlockView();
      return { ok: false, message: `failed to load the Python engine: ${message(e)}` };
    }
    this.py = py;
    let verdict: string | null;
    try {
      verdict = await serialized(async () => {
        await this.ensureHelpers(py);
        const syntax = await this.helper(py, 'lw_check(src)', { src });
        if (syntax !== null && syntax !== undefined && syntax !== '') return String(syntax);
        await this.helper(py, 'lw_compile(src)', { src });
        await this.helper(py, 'lw_begin()');
        return null;
      });
    } catch (e) {
      this.clearBlockView();
      return { ok: false, message: `compile check failed: ${message(e)}` };
    }
    if (typeof verdict === 'string') {
      this.clearBlockView();
      const [line, msg] = JSON.parse(verdict) as [number, string];
      return { ok: false, line, message: msg };
    }
    compiledSource.set(py, src);
    if (!keepState || this.ns === null) {
      this.ns?.destroy();
      this.ns = py.toPy({ __name__: '__main__' });
    }
    this.src = src;
    this.resetRunState();
    this.started = true; // lw_compile already zeroed the run state
    this.statements = (await this.json<[string | null, number, number, unknown][]>(
      py, 'lw_split_json(src)', { src },
    )).map(([text, first, last]) => ({ text, first, last }));
    await this.refresh(py);
    const verb = keepState ? 'resumed' : 'loaded';
    return {
      ok: true,
      summary: `${verb} · ${lineCount(src)} lines · ${this.statements.length} statements`,
    };
  }

  /** Zero the per-run view without touching the loaded source or namespace. */
  private resetRunState(): void {
    this.out = [];
    this.rawEvents = null;
    this.trace = null;
    this.flow = null;
    this.vars = new Map();
    this.prevVars = null;
    this.failure = null;
    this.exit = null;
    this.annotations = [];
    this.results = null;
    this.cursor = 0;
    this.started = false;
  }

  /**
   * Drop the per-block view state after a failed load/resume, so the panels
   * stop describing the previous block. The namespace and engine stay alive:
   * a later successful resume continues from them.
   */
  private clearBlockView(): void {
    this.src = null;
    this.statements = [];
    this.resetRunState();
  }

  // -- run / step ----------------------------------------------------------

  async run(): Promise<RunResult> {
    const py = this.py;
    if (!py || this.src === null) {
      return { finished: false, steps: 0, error: 'nothing is loaded — press Run first' };
    }
    const total = this.statements.length;
    // A finished, exited or failed block starts over; a paused one continues
    // from its cursor, keeping the events and results already collected.
    const fresh = this.failure !== null || this.exit !== null || this.cursor >= total;
    const from = fresh ? 0 : this.cursor;
    if (fresh) {
      this.cursor = 0;
      this.rawEvents = null;
      this.results = null;
      this.failure = null;
      this.exit = null;
      this.started = false;
    }
    // The diff baseline is the namespace as it stands at the start of the
    // run, so every `changed` mark means "changed by this run".
    this.prevVars = this.reprs();
    const ns = (this.ns ??= py.toPy({ __name__: '__main__' }));
    const epoch = this.epoch;
    return serialized(async () => {
      this.installWriters(py);
      let status: string;
      let thrown: string | null = null;
      try {
        await this.ensureHelpers(py);
        await this.ensureCompiled(py);
        status = String(await this.helper(py, `lw_run_range(ns, ${from})`, { ns }));
      } catch (e) {
        thrown = message(e);
        status = 'error';
      } finally {
        this.flush(py);
      }
      if (this.epoch !== epoch) return { finished: false, steps: 0 };
      if (status === 'done') this.cursor = total;
      if (status === 'error' || status === 'exit') await this.readFailure(py, thrown);
      await this.refresh(py);
      // A failed or exiting run still executed the statements its trace
      // covers; reflect them in the cursor so progress shows real work.
      const steps = status === 'done' ? total - from : this.attempted(from);
      if (status === 'error' || status === 'exit') {
        this.cursor = Math.min(total, from + steps);
      }
      if (status === 'done') return { finished: true, steps };
      if (status === 'exit') {
        return { finished: true, steps, exit: this.exit ?? 'exit(0)' };
      }
      return {
        finished: false,
        steps,
        error: this.failure?.error ?? thrown ?? 'unknown error',
      };
    });
  }

  async step(): Promise<{ ran: boolean; result?: RunResult }> {
    const py = this.py;
    if (!py || this.src === null) {
      return {
        ran: false,
        result: { finished: false, steps: 0, error: 'nothing is loaded — press Run first' },
      };
    }
    if (this.failure !== null) {
      return { ran: false, result: { finished: false, steps: 0, error: this.failure.error } };
    }
    if (this.exit !== null) {
      return { ran: false, result: { finished: true, steps: 0, exit: this.exit } };
    }
    const total = this.statements.length;
    const index = this.cursor;
    if (index >= total) return { ran: false, result: { finished: true, steps: 0 } };
    this.prevVars = this.reprs();
    const ns = (this.ns ??= py.toPy({ __name__: '__main__' }));
    const epoch = this.epoch;
    return serialized(async () => {
      this.installWriters(py);
      let status: string;
      let thrown: string | null = null;
      try {
        await this.ensureHelpers(py);
        await this.ensureCompiled(py);
        status = String(await this.helper(py, `lw_run_one(ns, ${index})`, { ns }));
      } catch (e) {
        thrown = message(e);
        status = 'error';
      } finally {
        this.flush(py);
      }
      if (this.epoch !== epoch) return { ran: false };
      this.cursor = index + 1;
      if (status === 'error' || status === 'exit') await this.readFailure(py, thrown);
      await this.refresh(py);
      if (status === 'error') {
        return {
          ran: true,
          result: {
            finished: true,
            steps: 1,
            error: this.failure?.error ?? thrown ?? 'unknown error',
          },
        };
      }
      if (status === 'exit') {
        return {
          ran: true,
          result: { finished: true, steps: 1, exit: this.exit ?? 'exit(0)' },
        };
      }
      // '1' ran and more statements remain; '0' means the engine has no
      // further statement to run, and a last statement also ends the block.
      if (status !== '1' || this.cursor >= total) {
        return { ran: true, result: { finished: true, steps: 1 } };
      }
      const next = this.statements[this.cursor];
      return {
        ran: true,
        result: {
          finished: false,
          steps: 1,
          ...(next === undefined ? {} : { pausedAt: next.first }),
        },
      };
    });
  }

  reset(): void {
    this.epoch++;
    this.ns?.destroy();
    this.ns = null;
    // Preserve src/statements so `reset(); await run()` re-runs the block.
    this.resetRunState();
  }

  state(): Panel[] {
    const events = parseEvents(this.rawEvents);
    return buildPanels({
      source: linesOf(this.src),
      flow: this.flow,
      vars: this.vars,
      prevVars: this.prevVars,
      failure: this.failure,
      annotations: this.annotations,
      console: this.out.join(''),
      running: false,
      progress: this.progressFor(events),
      events,
      results: this.results,
    });
  }

  dispose(): void {
    this.reset();
    this.src = null;
    this.statements = [];
    this.py = null;
  }

  // -- the execution stream ------------------------------------------------

  /** The repr baseline taken before a run or step. */
  private reprs(): Map<string, string> {
    return new Map([...this.vars].map(([name, info]) => [name, info.repr] as const));
  }

  /**
   * Make sure the helper's compiled tables are this session's source, and
   * that its run state is zeroed at the current cursor. The helper keeps one
   * compiled block per engine, so a load in another session invalidates this
   * one's tables; recompiling is cheap (parse + compile, no execution).
   */
  private async ensureCompiled(py: PyodideInterface): Promise<void> {
    const src = this.src;
    if (src === null) return;
    if (compiledSource.get(py) !== src) {
      await this.helper(py, 'lw_compile(src)', { src });
      compiledSource.set(py, src);
      this.started = false;
    }
    if (!this.started) {
      await this.helper(py, 'lw_begin()');
      this.started = true;
    }
  }

  /** Read the engine's failure story; never throws for program errors. */
  private async readFailure(py: PyodideInterface, thrown: string | null): Promise<void> {
    let raw: RawFailure | null = null;
    try {
      raw = await this.json<RawFailure | null>(py, 'lw_fail_exc()');
    } catch {
      raw = null;
    }
    const decoded = decodeFailure(raw);
    // SystemExit is a clean stop, not a crash: record the exit code and
    // leave the failure story empty so no traceback/locals panel appears.
    if (decoded?.exit !== null && decoded?.exit !== undefined) {
      this.exit = decoded.exit;
      this.failure = null;
      return;
    }
    const failure = decoded ?? {
      error: thrown ?? 'unknown error',
      traceback: [],
      exit: null,
    };
    if (thrown !== null && (raw === null || raw.error === undefined)) failure.error = thrown;
    this.failure = failure;
    // The lesson-only traceback belongs in the console: it is the text a
    // reader expects after a crash. A budget abort deliberately has none.
    if (failure.text !== undefined && failure.text !== '') {
      this.out.push(failure.text.trimEnd() + '\n');
    }
  }

  /**
   * Statements the failing run attempted: every top-level statement from the
   * run's start whose line was entered. LINE fires before the line executes,
   * so the statement that raised counts as attempted.
   */
  private attempted(from: number): number {
    const hit = new Set<number>();
    for (const row of this.trace ?? []) {
      const stmt = row[1];
      const count = row[2];
      if (stmt >= from && count > 0) hit.add(stmt);
    }
    return Math.min(hit.size, Math.max(0, this.statements.length - from));
  }

  /** The progress panel's data, computed from the cursor and event stream. */
  private progressFor(events: EventData | null): Progress | null {
    if (events === null) return null;
    const total = this.statements.length;
    const done = Math.min(this.cursor, total);
    if (done === 0 && events.events.length === 0) return null;
    const last = done === 0 ? undefined : this.statements[done - 1];
    const aborted = this.failure?.error.startsWith('ExecutionBudget') === true;
    const calls = events.calls.reduce((sum, call) => sum + call[1], 0);
    return {
      from: last?.first ?? 0,
      to: last?.last ?? 0,
      done,
      total,
      live: false,
      lines: events.lines,
      calls,
      functions: events.calls.length,
      elapsedMs: events.elapsedMs,
      truncated: events.truncated,
      aborted,
    };
  }

  private installWriters(py: PyodideInterface): void {
    // Pyodide's `batched` handlers only deliver complete lines: an
    // unflushed tail would be dropped here and later leak into whichever
    // session writes the next newline (the handlers are engine-global).
    // `write` Writers receive every byte chunk verbatim instead.
    const decoder = new TextDecoder();
    const push = (b: Uint8Array): number => {
      this.out.push(decoder.decode(b, { stream: true }));
      return b.length;
    };
    py.setStdout({ write: push });
    py.setStderr({ write: push });
  }

  /** Flush Python's own buffered streams, then detach the write handlers. */
  private flush(py: PyodideInterface): void {
    try {
      py.runPython('import sys; sys.stdout.flush(); sys.stderr.flush()');
    } catch {
      // flushing must never mask the run's own result
    }
    py.setStdout();
    py.setStderr();
  }

  // -- snapshots -----------------------------------------------------------

  /** Re-read every panel's data after a load, run or step. */
  private async refresh(py: PyodideInterface): Promise<void> {
    const ns = this.ns;
    if (ns === null) return;
    this.rawEvents = await this.json<RawEventData>(py, 'lw_events()');
    this.trace = await this.json<RawTrace>(py, 'lw_trace()');
    this.flow = decodeFlow(await this.json<RawFlow | null>(py, 'lw_flow()'));
    this.results = await this.json<[number, string][]>(py, 'lw_results()');
    this.annotations = await this.json<AnnotationRow[]>(py, 'lw_annotations(ns)', { ns });
    const vars = await this.json<Record<string, VarInfo>>(py, 'lw_snapshot(ns)', { ns });
    this.vars = new Map(Object.entries(vars ?? {}));
  }

  // -- engine plumbing -----------------------------------------------------

  private async ensureHelpers(py: PyodideInterface): Promise<void> {
    if (helperReady.has(py)) return;
    await py.runPythonAsync(TOOLKIT_SOURCE);
    helperReady.add(py);
  }

  /** Evaluate a helper expression with optional locals, decoded to JS. */
  private async helper(
    py: PyodideInterface,
    code: string,
    locals?: Record<string, unknown>,
  ): Promise<unknown> {
    const lc = locals === undefined ? null : py.toPy(locals);
    try {
      const raw = await py.runPythonAsync(code, {
        globals: py.globals,
        ...(lc === null ? {} : { locals: lc }),
      });
      return raw instanceof Uint8Array ? new TextDecoder().decode(raw) : raw;
    } finally {
      lc?.destroy();
    }
  }

  private async json<T>(
    py: PyodideInterface,
    code: string,
    locals?: Record<string, unknown>,
  ): Promise<T> {
    const text = await this.helper(py, code, locals);
    if (typeof text !== 'string') {
      throw new Error(`helper ${code} returned ${typeof text}, expected JSON text`);
    }
    return JSON.parse(text) as T;
  }
}

function lineCount(src: string): number {
  const t = src.trimEnd();
  return t.length === 0 ? 0 : t.split('\n').length;
}

/** Split a source into its lines exactly as Python counts them. */
function linesOf(src: string | null): string[] {
  if (src === null) return [];
  const lines = src.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((l) => l.replace(/\r$/, ''));
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Decode the helper's failure JSON (snake_case) into the panel shape. */
function decodeFailure(raw: RawFailure | null): FailureData | null {
  if (raw === null) return null;
  const failure: FailureData = {
    error: raw.error ?? 'unknown error',
    traceback: raw.traceback ?? [],
    exit: raw.exit ?? null,
  };
  if (raw.text !== undefined) failure.text = raw.text;
  if (raw.frames !== undefined) failure.frames = raw.frames;
  const omitted = raw.framesOmitted ?? raw.frames_omitted;
  if (omitted !== undefined) failure.framesOmitted = omitted;
  return failure;
}

function decodeFlow(raw: RawFlow | null): FlowData | null {
  if (raw === null) return null;
  return {
    hits: raw.hits ?? 0,
    overflow: raw.overflow ?? false,
    dataTruncated: raw.dataTruncated ?? raw.data_truncated ?? false,
    loops: raw.loops ?? [],
    branches: raw.branches ?? [],
  };
}
