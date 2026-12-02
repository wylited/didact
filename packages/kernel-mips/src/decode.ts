// MIPS32 word decoder + single-cycle control unit.
//
// `decodeInto` is the hot path: the interpreter calls it once per fetched
// word and reuses one scratch `Decoded` for the whole run. `decodeWord`
// is the allocating convenience wrapper for callers that need a fresh
// value (tests, one-off tooling).
//
// The control table follows the Lab 3 single-cycle datapath: nine signals
// (RegDst, ALUSrc, MemtoReg, RegWrite, MemRead, MemWrite, Branch, Jump,
// ALUOp), where `X` means "don't care" on the sheet. ALUOp is the 2-bit
// code the main control unit emits; `aluControl` turns it (plus the funct
// field for R-type) into the 4-bit ALU operation code.

export type Format = 'R' | 'I' | 'J' | 'SPECIAL' | 'REGIMM';

/** One decoded MIPS32 instruction word. */
export interface Decoded {
  word: number;    // the raw 32-bit word, >>> 0
  op: number;      // [31:26]
  rs: number;      // [25:21]
  rt: number;      // [20:16]
  rd: number;      // [15:11]
  shamt: number;   // [10:6]
  funct: number;   // [5:0]
  imm: number;     // [15:0], zero-extended
  simm: number;    // [15:0], sign-extended
  target: number;  // [25:0]
  format: Format;
}

/** A control signal: 0, 1, or the sheet's don't-care marker. */
export type Signal = 0 | 1 | 'X';
/** ALUOp is a 2-bit code, or don't-care for jumps. */
export type AluOp = 0 | 1 | 2 | 'X';

/** The nine single-cycle control signals plus the decode summary. */
export interface ControlRow {
  RegDst: Signal;
  ALUSrc: Signal;
  MemtoReg: Signal;
  RegWrite: Signal;
  MemRead: Signal;
  MemWrite: Signal;
  Branch: Signal;
  Jump: Signal;
  ALUOp: AluOp;
  func: number;          // raw [5:0] bits (target bits for J-format)
  alu: number | null;    // 4-bit ALU operation code, null when undefined
  aluName: string;       // 'add' | 'sub' | … | '—'
  unknown: boolean;      // no control row can be derived for this word
}

/** One field row for the decode panel: source bits and decimal value. */
export interface BitField {
  label: string;
  bits: string;   // '31:26'
  value: number;  // unsigned decimal
}

const ALU_NAMES: Readonly<Record<number, string>> = {
  0: 'and',
  1: 'or',
  2: 'add',
  6: 'sub',
  7: 'slt',
  12: 'nor',
};

/** R-type functions with a defined ALU operation in this datapath. */
const R_TYPE_FUNCTS = new Set([0x20, 0x22, 0x24, 0x25, 0x27, 0x2a]);

function formatOf(op: number, funct: number): Format {
  if (op === 0) return R_TYPE_FUNCTS.has(funct) ? 'R' : 'SPECIAL';
  if (op === 1) return 'REGIMM';
  if (op === 2 || op === 3) return 'J';
  return 'I';
}

/** Decode `word` into `out` (reused scratch) and return it. */
export function decodeInto(word: number, out: Decoded): Decoded {
  const w = word >>> 0;
  const op = w >>> 26;
  const funct = w & 0x3f;
  const imm = w & 0xffff;
  out.word = w;
  out.op = op;
  out.rs = (w >>> 21) & 31;
  out.rt = (w >>> 16) & 31;
  out.rd = (w >>> 11) & 31;
  out.shamt = (w >>> 6) & 31;
  out.funct = funct;
  out.imm = imm;
  out.simm = imm >= 0x8000 ? imm - 0x10000 : imm;
  out.target = w & 0x03ff_ffff;
  out.format = formatOf(op, funct);
  return out;
}

/** Allocating decode; use `decodeInto` on hot paths. */
export function decodeWord(word: number): Decoded {
  return decodeInto(word, {
    word: 0, op: 0, rs: 0, rt: 0, rd: 0, shamt: 0,
    funct: 0, imm: 0, simm: 0, target: 0, format: 'I',
  });
}

/**
 * The 4-bit ALU operation for `(aluOp, funct)`:
 * ALUOp 00 → add, 01 → sub, 10 → the R-type funct table.
 * Returns null for functions this datapath does not implement.
 */
export function aluControl(aluOp: number, funct: number): number | null {
  if (aluOp === 0) return 2; // add — lw/sw/addi
  if (aluOp === 1) return 6; // sub — beq/bne
  if (aluOp !== 2) return null;
  switch (funct) {
    case 0x20: return 2;  // add
    case 0x22: return 6;  // sub
    case 0x24: return 0;  // and
    case 0x25: return 1;  // or
    case 0x27: return 12; // nor
    case 0x2a: return 7;  // slt
    default: return null;
  }
}

function blankControl(): ControlRow {
  return {
    RegDst: 'X', ALUSrc: 'X', MemtoReg: 'X', RegWrite: 'X',
    MemRead: 'X', MemWrite: 'X', Branch: 'X', Jump: 'X', ALUOp: 'X',
    func: 0, alu: null, aluName: '—', unknown: false,
  };
}

function finish(out: ControlRow, alu: number | null, unknown = false): ControlRow {
  out.alu = alu;
  out.aluName = alu === null ? '—' : (ALU_NAMES[alu] ?? '—');
  out.unknown = unknown;
  return out;
}

/** Common defaults for an instruction whose control row is undefined. */
function unknownRow(out: ControlRow, d: Decoded): ControlRow {
  out.RegDst = 'X'; out.ALUSrc = 'X'; out.MemtoReg = 'X'; out.RegWrite = 0;
  out.MemRead = 0; out.MemWrite = 0; out.Branch = 0; out.Jump = 0; out.ALUOp = 'X';
  out.func = d.funct;
  return finish(out, null, true);
}

/**
 * The nine control signals for a decoded word. Pass `out` to reuse a
 * scratch row on hot paths; without it a fresh row is allocated.
 */
export function controlOf(d: Decoded, out: ControlRow = blankControl()): ControlRow {
  out.func = d.funct;

  switch (d.op) {
    case 0x00: { // SPECIAL — R-type
      out.RegDst = 1; out.ALUSrc = 0; out.MemtoReg = 0;
      out.MemRead = 0; out.MemWrite = 0; out.Branch = 0; out.Jump = 0;
      switch (d.funct) {
        case 0x08: // jr
          out.RegWrite = 0; out.ALUOp = 'X';
          return finish(out, null);
        case 0x09: // jalr
          out.RegWrite = 1; out.ALUOp = 'X';
          return finish(out, null);
        case 0x0c: // syscall
          out.RegWrite = 0; out.ALUOp = 'X';
          return finish(out, null);
        case 0x10: case 0x12: // mfhi / mflo
          out.RegWrite = 1; out.ALUOp = 'X';
          return finish(out, null);
        case 0x11: case 0x13: // mthi / mtlo
          out.RegWrite = 0; out.ALUOp = 'X';
          return finish(out, null);
        case 0x18: case 0x19: case 0x1a: case 0x1b: // mult/multu/div/divu
          out.RegWrite = 0; out.ALUOp = 'X';
          return finish(out, null);
        default: {
          out.RegWrite = 1; out.ALUOp = 2;
          const alu = aluControl(2, d.funct);
          return finish(out, alu, alu === null);
        }
      }
    }

    case 0x01: // REGIMM — bltz/bgez
      out.RegDst = 'X'; out.ALUSrc = 0; out.MemtoReg = 'X';
      out.RegWrite = 0; out.MemRead = 0; out.MemWrite = 0;
      out.Branch = 1; out.Jump = 0; out.ALUOp = 1;
      return finish(out, aluControl(1, d.funct), d.rt > 1);

    case 0x02: // j
      out.RegDst = 'X'; out.ALUSrc = 'X'; out.MemtoReg = 'X';
      out.RegWrite = 0; out.MemRead = 0; out.MemWrite = 0;
      out.Branch = 0; out.Jump = 1; out.ALUOp = 'X';
      return finish(out, null);

    case 0x03: // jal
      out.RegDst = 'X'; out.ALUSrc = 'X'; out.MemtoReg = 'X';
      out.RegWrite = 1; out.MemRead = 0; out.MemWrite = 0;
      out.Branch = 0; out.Jump = 1; out.ALUOp = 'X';
      return finish(out, null);

    case 0x04: case 0x05: // beq / bne
    case 0x06: case 0x07: // blez / bgtz
      out.RegDst = 'X'; out.ALUSrc = 0; out.MemtoReg = 'X';
      out.RegWrite = 0; out.MemRead = 0; out.MemWrite = 0;
      out.Branch = 1; out.Jump = 0; out.ALUOp = 1;
      return finish(out, aluControl(1, d.funct));

    case 0x08: case 0x09: // addi / addiu
      out.RegDst = 0; out.ALUSrc = 1; out.MemtoReg = 0;
      out.RegWrite = 1; out.MemRead = 0; out.MemWrite = 0;
      out.Branch = 0; out.Jump = 0; out.ALUOp = 0;
      return finish(out, aluControl(0, d.funct));

    case 0x0a: case 0x0b: // slti / sltiu
      out.RegDst = 0; out.ALUSrc = 1; out.MemtoReg = 0;
      out.RegWrite = 1; out.MemRead = 0; out.MemWrite = 0;
      out.Branch = 0; out.Jump = 0; out.ALUOp = 2;
      return finish(out, 7); // slt

    case 0x0c: // andi
      out.RegDst = 0; out.ALUSrc = 1; out.MemtoReg = 0;
      out.RegWrite = 1; out.MemRead = 0; out.MemWrite = 0;
      out.Branch = 0; out.Jump = 0; out.ALUOp = 2;
      return finish(out, 0);

    case 0x0d: // ori
      out.RegDst = 0; out.ALUSrc = 1; out.MemtoReg = 0;
      out.RegWrite = 1; out.MemRead = 0; out.MemWrite = 0;
      out.Branch = 0; out.Jump = 0; out.ALUOp = 2;
      return finish(out, 1);

    case 0x0e: // xori — no XOR operation in this datapath
      out.RegDst = 0; out.ALUSrc = 1; out.MemtoReg = 0;
      out.RegWrite = 1; out.MemRead = 0; out.MemWrite = 0;
      out.Branch = 0; out.Jump = 0; out.ALUOp = 2;
      return finish(out, null, true);

    case 0x0f: // lui
      out.RegDst = 0; out.ALUSrc = 1; out.MemtoReg = 0;
      out.RegWrite = 1; out.MemRead = 0; out.MemWrite = 0;
      out.Branch = 0; out.Jump = 0; out.ALUOp = 'X';
      return finish(out, null);

    case 0x20: case 0x21: case 0x23: case 0x24: case 0x25: // loads
      out.RegDst = 0; out.ALUSrc = 1; out.MemtoReg = 1;
      out.RegWrite = 1; out.MemRead = 1; out.MemWrite = 0;
      out.Branch = 0; out.Jump = 0; out.ALUOp = 0;
      return finish(out, aluControl(0, d.funct));

    case 0x28: case 0x29: case 0x2b: // stores
      out.RegDst = 'X'; out.ALUSrc = 1; out.MemtoReg = 'X';
      out.RegWrite = 0; out.MemRead = 0; out.MemWrite = 1;
      out.Branch = 0; out.Jump = 0; out.ALUOp = 0;
      return finish(out, aluControl(0, d.funct));

    default:
      return unknownRow(out, d);
  }
}

/** The bit fields the panel labels for this word's format. */
export function fieldBits(d: Decoded): BitField[] {
  if (d.op === 2 || d.op === 3) {
    return [
      { label: 'op', bits: '31:26', value: d.op },
      { label: 'target', bits: '25:0', value: d.target },
    ];
  }
  const common: BitField[] = [
    { label: 'op', bits: '31:26', value: d.op },
    { label: 'rs', bits: '25:21', value: d.rs },
    { label: 'rt', bits: '20:16', value: d.rt },
  ];
  if (d.op === 0) {
    return [
      ...common,
      { label: 'rd', bits: '15:11', value: d.rd },
      { label: 'shamt', bits: '10:6', value: d.shamt },
      { label: 'funct', bits: '5:0', value: d.funct },
    ];
  }
  return [...common, { label: 'imm', bits: '15:0', value: d.imm }];
}
