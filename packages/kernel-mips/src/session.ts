// Session: the pure-TS MIPS32 interpreter behind the Kernel/Session
// contract. Same discipline as the x86-64 kernel: 1,000,000-instruction
// run budget, stop-before-instruction breakpoints, one-instruction stepping,
// reset to the just-assembled state, and panels built from live machine
// state. The listing's bytes column shows the encoded 32-bit word of each
// machine instruction (pseudo-ops appear as their expanded rows, all mapped
// back to the source line); the hexdump shows live .data bytes.

import { ABI_NAMES, assemble, type AssembleOptions, type WordRow } from './asm';
import { controlOf, decodeInto, decodeWord, fieldBits, type ControlRow, type Decoded, type Signal } from './decode';
import { MipsMachine } from './machine';
import type { Field, LoadResult, ListingRow, Panel, RunResult, Session } from './types';

const RUN_BUDGET = 1_000_000;
const HEXDUMP_BYTES = 256;
const HEXDUMP_ROW = 16;

function hex8(v: number): string { return (v >>> 0).toString(16).padStart(8, '0'); }

function hex2(v: number): string { return (v & 0xff).toString(16).padStart(2, '0'); }

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function regName(n: number): string { return `$${ABI_NAMES[n]!}`; }

/** The Lab 3 signal order (RegWrite and ALUOp included). */
const SIGNALS = [
  'RegDst', 'ALUSrc', 'MemtoReg', 'RegWrite', 'MemRead', 'MemWrite', 'Branch', 'Jump', 'ALUOp',
] as const;

function aluOpText(v: ControlRow['ALUOp']): string {
  return v === 'X' ? 'XX' : v.toString(2).padStart(2, '0');
}

function aluText(c: ControlRow): string {
  return c.alu === null ? '—' : `${c.aluName} 0x${(c.alu & 0xf).toString(16)}`;
}

function signalValue(c: ControlRow, key: (typeof SIGNALS)[number]): string {
  return key === 'ALUOp' ? aluOpText(c.ALUOp) : (c[key] as Signal).toString();
}

/** One-line dataflow context for the decoded instruction. */
function contextText(d: Decoded, addr: number): string {
  switch (d.op) {
    // Loads and stores: base register + sign-extended offset.
    case 0x20: case 0x21: case 0x23: case 0x24: case 0x25:
    case 0x28: case 0x29: case 0x2b: {
      const sign = d.simm < 0 ? '-' : '+';
      return `effective address ${regName(d.rs)} ${sign} ${Math.abs(d.simm)}`;
    }
    // Conditional branches: pc + 4 + (offset << 2).
    case 0x01: case 0x04: case 0x05: case 0x06: case 0x07:
      return `branch target 0x${hex8((addr + 4 + (d.simm << 2)) >>> 0)}`;
    // Direct jumps: {(pc + 4)[31:28], target, 00}.
    case 0x02: case 0x03:
      return `jump target 0x${hex8((((addr + 4) & 0xf000_0000) | (d.target << 2)) >>> 0)}`;
    default:
      return 'next PC: PC + 4';
  }
}

function signalChips(c: ControlRow): string {
  return SIGNALS.map((key) =>
    `<span class="mips-sig"><span class="mips-sig-name">${key}</span> `
    + `<span class="mips-sig-val">${signalValue(c, key)}</span></span>`).join('');
}

function signalCells(c: ControlRow): string {
  return SIGNALS.map((key) => `<td class="mips-sig">${signalValue(c, key)}</td>`).join('');
}

function fieldRows(d: Decoded): string {
  return fieldBits(d).map((f) =>
    `<tr class="mips-field"><td class="mips-field-name">${f.label}</td>`
    + `<td class="mips-field-bits">[${f.bits}]</td>`
    + `<td class="mips-field-val">${f.value}</td></tr>`).join('');
}

function programTable(
  m: MipsMachine,
  scratch: Decoded,
  control: ControlRow,
  current: number,
): string {
  const rows = m.words.map((w, i) => {
    decodeInto(w.word, scratch);
    controlOf(scratch, control);
    const cls = i === current ? 'mips-row mips-current' : 'mips-row';
    return `<tr class="${cls}" data-index="${i + 1}">`
      + `<td class="mips-idx">${i + 1}</td>`
      + `<td class="mips-addr">0x${hex8(w.addr)}</td>`
      + `<td class="mips-word">0x${hex8(w.word)}</td>`
      + `<td class="mips-src">${escapeHtml(w.text)}</td>`
      + `<td class="mips-op">0x${hex2(scratch.op)}</td>`
      + signalCells(control)
      + `<td class="mips-func">0x${hex2(scratch.funct)}</td>`
      + `<td class="mips-alu">${aluText(control)}</td>`
      + '</tr>';
  }).join('');
  return '<table class="mips-prog"><thead><tr>'
    + '<th>index</th><th>address</th><th>word</th><th>source</th><th>opcode</th>'
    + SIGNALS.map((key) => `<th>${key}</th>`).join('')
    + '<th>funct</th><th>ALU</th></tr></thead><tbody>'
    + rows
    + '</tbody></table>';
}

/** The `mips-decode` panel: live single-instruction detail plus the
 *  control table for every assembled word. */
function decodePanel(m: MipsMachine, rowDecoded: Decoded, rowControl: ControlRow): string {
  const view = m.inspect();
  const d = decodeInto(view.word, m.decoded);
  const c = controlOf(d, m.control);
  const body = '<div class="mips-xray">'
    + '<div class="mips-now">'
    + `<div class="mips-head"><span class="mips-word">0x${hex8(view.word)}</span> `
    + `<span class="mips-line">line ${view.line}</span> `
    + `<span class="mips-text">${escapeHtml(view.text)}</span></div>`
    + '<table class="mips-fields"><thead><tr><th>field</th><th>bits</th><th>value</th>'
    + `</tr></thead><tbody>${fieldRows(d)}</tbody></table>`
    + `<div class="mips-signals">${signalChips(c)}`
    + `<span class="mips-sig mips-alu"><span class="mips-sig-name">ALU</span> `
    + `<span class="mips-sig-val">${aluText(c)}</span></span></div>`
    + `<div class="mips-context">${escapeHtml(contextText(d, view.addr))}</div>`
    + '</div>'
    + '<div class="mips-prog-wrap">'
    + programTable(m, rowDecoded, rowControl, m.inspectRowIndex())
    + '</div></div>';
  return body;
}

export type MipsProfile = AssembleOptions;

export class MipsSession implements Session {
  private machine: MipsMachine | null = null;
  private program: { words: WordRow[]; data: Uint8Array } | null = null;
  private comments = new Map<number, string>();
  /** Scratch pair reused while building the program control table. */
  private readonly rowDecoded: Decoded = decodeWord(0);
  private readonly rowControl: ControlRow = controlOf(this.rowDecoded);

  constructor(private readonly options: MipsProfile = {}) {}

  async load(src: string): Promise<LoadResult> {
    const result = assemble(src, this.options);
    if (!result.ok) {
      this.program = null;
      this.machine = null;
      this.comments = new Map();
      const first = result.errors[0] ?? { line: 1, message: 'cannot assemble this block' };
      return { ok: false, line: first.line, message: first.message };
    }
    this.program = { words: result.words, data: result.data };
    this.comments = result.comments;
    this.machine = new MipsMachine(this.program, this.options);
    return { ok: true, summary: `loaded · ${result.words.length} instructions` };
  }

  async run(breakpoints?: number[]): Promise<RunResult> {
    const m = this.machine;
    if (!m) return { finished: false, steps: 0, error: 'nothing is loaded' };
    if (m.error !== null) return { finished: false, steps: m.steps, error: m.error };
    if (m.finished) return { finished: true, steps: m.steps, ...exitOf(m) };
    const paused = m.run(RUN_BUDGET, breakpoints !== undefined ? new Set(breakpoints) : null);
    if (paused !== null) return { finished: false, steps: m.steps, pausedAt: paused };
    if (m.error !== null) return { finished: false, steps: m.steps, error: m.error };
    return { finished: true, steps: m.steps, ...exitOf(m) };
  }

  async step(): Promise<{ ran: boolean; result?: RunResult }> {
    const m = this.machine;
    if (!m) return { ran: false, result: { finished: false, steps: 0, error: 'nothing is loaded' } };
    if (m.error !== null) return { ran: false, result: { finished: false, steps: m.steps, error: m.error } };
    if (m.finished) return { ran: false, result: { finished: true, steps: m.steps, ...exitOf(m) } };
    const before = m.steps;
    m.step();
    return m.steps > before ? { ran: true, result: runResult(m) } : { ran: false, result: runResult(m) };
  }

  reset(): void {
    if (this.program !== null) this.machine = new MipsMachine(this.program, this.options);
  }

  state(): Panel[] {
    const m = this.machine;
    if (!m) return [];
    const changed = m.changed;

    const fields: Field[] = ABI_NAMES.map((name, idx) => ({
      key: name,
      value: `0x${hex8(m.regs[idx]!)}`,
      sub: String(m.regs[idx]! | 0), // signed decimal: two's complement on display
      ...(changed.has(name) ? { changed: true } : {}),
    }));

    const hiLoPc: Field[] = [
      { key: 'hi', value: `0x${hex8(m.hi)}`, sub: String(m.hi | 0), ...(changed.has('hi') ? { changed: true } : {}) },
      { key: 'lo', value: `0x${hex8(m.lo)}`, sub: String(m.lo | 0), ...(changed.has('lo') ? { changed: true } : {}) },
      { key: 'pc', value: `0x${hex8(m.pc)}`, ...(changed.has('pc') ? { changed: true } : {}) },
    ];

    const current = m.currentRowIndex();
    const rows: ListingRow[] = m.words.map((w, i) => ({
      addr: w.addr,
      bytes: `${hex8(w.word).slice(0, 2)} ${hex8(w.word).slice(2, 4)} ${hex8(w.word).slice(4, 6)} ${hex8(w.word).slice(6, 8)}`,
      text: w.text,
      line: w.line,
      ...(i === current ? { current: true } : {}),
      // The only tooltip: the source line's own trailing # comment.
      ...(this.comments.get(w.line) !== undefined ? { tip: this.comments.get(w.line) } : {}),
    }));

    const hexdump: { addr: number; bytes: number[]; ascii: string }[] = [];
    const span = Math.min(m.dataLen, HEXDUMP_BYTES);
    for (let off = 0; off < span; off += HEXDUMP_ROW) {
      const row: number[] = [];
      for (let i = 0; i < HEXDUMP_ROW && off + i < span; i++) row.push(m.readByte(m.dataBase + off + i) ?? 0);
      hexdump.push({
        addr: m.dataBase + off,
        bytes: row,
        ascii: row.map((b) => (b >= 0x20 && b <= 0x7e) ? String.fromCharCode(b) : '.').join(''),
      });
    }

    return [
      { kind: 'fields', id: 'registers', title: 'Registers', fields },
      {
        kind: 'html',
        id: 'mips-decode',
        title: 'Instruction · decode + control',
        html: decodePanel(m, this.rowDecoded, this.rowControl),
      },
      { kind: 'fields', id: 'hi-lo-pc', title: 'hi · lo · pc', fields: hiLoPc },
      { kind: 'listing', id: 'listing', title: 'Program', rows },
      { kind: 'hexdump', id: 'memory', title: '.data', rows: hexdump },
      { kind: 'console', id: 'output', title: 'Output', text: m.output },
    ];
  }

  dispose(): void {
    this.machine = null;
    this.program = null;
    this.comments = new Map();
  }
}

function exitOf(m: MipsMachine): { exit?: string } {
  return m.exitCode !== null ? { exit: `exit(${m.exitCode})` } : {};
}

function runResult(m: MipsMachine): RunResult {
  if (m.error !== null) return { finished: false, steps: m.steps, error: m.error };
  if (m.finished) return { finished: true, steps: m.steps, ...exitOf(m) };
  return { finished: false, steps: m.steps };
}

