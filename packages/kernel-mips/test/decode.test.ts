import { describe, expect, it } from 'vitest';
import {
  aluControl, controlOf, decodeInto, decodeWord, fieldBits, mipsKernel,
  type AluOp, type Format, type Panel, type Signal,
} from '../src/index';

const SIGNALS = [
  'RegDst', 'ALUSrc', 'MemtoReg', 'RegWrite', 'MemRead', 'MemWrite', 'Branch', 'Jump', 'ALUOp',
] as const;

interface LabRow {
  word: number;
  format: Format;
  op: number;
  RegDst: Signal;
  ALUSrc: Signal;
  MemtoReg: Signal;
  RegWrite: Signal;
  MemRead: Signal;
  MemWrite: Signal;
  Branch: Signal;
  Jump: Signal;
  ALUOp: AluOp;
  func: number;
  alu: number | null;
  aluName: string;
}

/** The ten Lab 3 words, exactly as the single-cycle datapath sheet lists them. */
const LAB3: readonly LabRow[] = [
  {
    word: 0x8c08_0008, format: 'I', op: 0x23,
    RegDst: 0, ALUSrc: 1, MemtoReg: 1, RegWrite: 1, MemRead: 1, MemWrite: 0,
    Branch: 0, Jump: 0, ALUOp: 0, func: 0x08, alu: 2, aluName: 'add',
  },
  {
    word: 0x0042_8020, format: 'R', op: 0x00,
    RegDst: 1, ALUSrc: 0, MemtoReg: 0, RegWrite: 1, MemRead: 0, MemWrite: 0,
    Branch: 0, Jump: 0, ALUOp: 2, func: 0x20, alu: 2, aluName: 'add',
  },
  {
    word: 0xac08_0004, format: 'I', op: 0x2b,
    RegDst: 'X', ALUSrc: 1, MemtoReg: 'X', RegWrite: 0, MemRead: 0, MemWrite: 1,
    Branch: 0, Jump: 0, ALUOp: 0, func: 0x04, alu: 2, aluName: 'add',
  },
  {
    word: 0x0042_4022, format: 'R', op: 0x00,
    RegDst: 1, ALUSrc: 0, MemtoReg: 0, RegWrite: 1, MemRead: 0, MemWrite: 0,
    Branch: 0, Jump: 0, ALUOp: 2, func: 0x22, alu: 6, aluName: 'sub',
  },
  {
    word: 0x0149_2825, format: 'R', op: 0x00,
    RegDst: 1, ALUSrc: 0, MemtoReg: 0, RegWrite: 1, MemRead: 0, MemWrite: 0,
    Branch: 0, Jump: 0, ALUOp: 2, func: 0x25, alu: 1, aluName: 'or',
  },
  {
    word: 0x0149_3024, format: 'R', op: 0x00,
    RegDst: 1, ALUSrc: 0, MemtoReg: 0, RegWrite: 1, MemRead: 0, MemWrite: 0,
    Branch: 0, Jump: 0, ALUOp: 2, func: 0x24, alu: 0, aluName: 'and',
  },
  {
    word: 0x0149_3827, format: 'R', op: 0x00,
    RegDst: 1, ALUSrc: 0, MemtoReg: 0, RegWrite: 1, MemRead: 0, MemWrite: 0,
    Branch: 0, Jump: 0, ALUOp: 2, func: 0x27, alu: 12, aluName: 'nor',
  },
  {
    word: 0x0149_082a, format: 'R', op: 0x00,
    RegDst: 1, ALUSrc: 0, MemtoReg: 0, RegWrite: 1, MemRead: 0, MemWrite: 0,
    Branch: 0, Jump: 0, ALUOp: 2, func: 0x2a, alu: 7, aluName: 'slt',
  },
  {
    word: 0x1020_0000, format: 'I', op: 0x04,
    RegDst: 'X', ALUSrc: 0, MemtoReg: 'X', RegWrite: 0, MemRead: 0, MemWrite: 0,
    Branch: 1, Jump: 0, ALUOp: 1, func: 0x00, alu: 6, aluName: 'sub',
  },
  {
    word: 0x0800_0009, format: 'J', op: 0x02,
    RegDst: 'X', ALUSrc: 'X', MemtoReg: 'X', RegWrite: 0, MemRead: 0, MemWrite: 0,
    Branch: 0, Jump: 1, ALUOp: 'X', func: 0x09, alu: null, aluName: '—',
  },
];

function hex8(v: number): string { return (v >>> 0).toString(16).padStart(8, '0'); }
function hex2(v: number): string { return (v & 0xff).toString(16).padStart(2, '0'); }

function htmlPanel(panels: readonly Panel[]): Extract<Panel, { kind: 'html' }> {
  const panel = panels.find((p) => p.id === 'mips-decode');
  if (panel === undefined || panel.kind !== 'html') throw new Error('mips-decode panel missing');
  return panel;
}

/** The exact <tr> programTable emits, for row-by-row assertions. */
function expectedRow(
  index: number,
  addr: number,
  word: number,
  src: string,
  op: number,
  signals: readonly string[],
  func: number,
  alu: string,
  current = false,
): string {
  const cls = current ? 'mips-row mips-current' : 'mips-row';
  return `<tr class="${cls}" data-index="${index}">`
    + `<td class="mips-idx">${index}</td>`
    + `<td class="mips-addr">0x${hex8(addr)}</td>`
    + `<td class="mips-word">0x${hex8(word)}</td>`
    + `<td class="mips-src">${src}</td>`
    + `<td class="mips-op">0x${hex2(op)}</td>`
    + signals.map((v) => `<td class="mips-sig">${v}</td>`).join('')
    + `<td class="mips-func">0x${hex2(func)}</td>`
    + `<td class="mips-alu">${alu}</td></tr>`;
}

describe('decode: the ten Lab 3 words', () => {
  it('decodes opcode/fields/format exactly', () => {
    for (const row of LAB3) {
      const d = decodeWord(row.word);
      expect(d.word).toBe(row.word);
      expect(d.op).toBe(row.op);
      expect(d.format).toBe(row.format);
    }
  });

  it('emits the sheet control row for each word', () => {
    for (const row of LAB3) {
      const c = controlOf(decodeWord(row.word));
      const got = {
        RegDst: c.RegDst, ALUSrc: c.ALUSrc, MemtoReg: c.MemtoReg, RegWrite: c.RegWrite,
        MemRead: c.MemRead, MemWrite: c.MemWrite, Branch: c.Branch, Jump: c.Jump,
        ALUOp: c.ALUOp, func: c.func, alu: c.alu, aluName: c.aluName,
      };
      const want = {
        RegDst: row.RegDst, ALUSrc: row.ALUSrc, MemtoReg: row.MemtoReg, RegWrite: row.RegWrite,
        MemRead: row.MemRead, MemWrite: row.MemWrite, Branch: row.Branch, Jump: row.Jump,
        ALUOp: row.ALUOp, func: row.func, alu: row.alu, aluName: row.aluName,
      };
      expect(got, `0x${hex8(row.word)}`).toEqual(want);
      expect(c.unknown).toBe(false);
    }
  });

  it('marks J-format and exposes the raw low bits as func', () => {
    const d = decodeWord(0x0800_0009);
    expect(d.format).toBe('J');
    expect(d.target).toBe(9);
    expect(d.funct).toBe(0x09);
    expect(controlOf(d).Jump).toBe(1);
  });

  it('sign-extends immediates and keeps the unsigned copy', () => {
    const d = decodeWord(0x8c08_fffc);
    expect(d.imm).toBe(0xfffc);
    expect(d.simm).toBe(-4);
  });
});

describe('decode: scratch reuse and ALU control', () => {
  it('decodeInto fills and returns the same object', () => {
    const out = decodeWord(0);
    expect(decodeInto(0x8c08_0008, out)).toBe(out);
    expect(out.op).toBe(0x23);
    expect(out.rs).toBe(0);
    expect(out.rt).toBe(8);
    expect(out.imm).toBe(8);
    expect(out.format).toBe('I');
  });

  it('maps ALUOp 00/01 to add/sub and 10 through the funct table', () => {
    expect(aluControl(0, 0x00)).toBe(2); // add
    expect(aluControl(1, 0x20)).toBe(6); // sub
    const rType: ReadonlyArray<readonly [number, number]> = [
      [0x20, 2], [0x22, 6], [0x24, 0], [0x25, 1], [0x27, 12], [0x2a, 7],
    ];
    for (const [funct, alu] of rType) expect(aluControl(2, funct)).toBe(alu);
  });

  it('returns null for unknown ALUOp or funct', () => {
    expect(aluControl(2, 0x21)).toBeNull();
    expect(aluControl(2, 0x2b)).toBeNull();
    expect(aluControl(2, 0x3f)).toBeNull();
    expect(aluControl(3, 0x20)).toBeNull();
  });

  it('flags an unknown opcode and unknown funct as unknown', () => {
    const badOp = controlOf(decodeWord(0xfc00_0000));
    expect(badOp.unknown).toBe(true);
    expect(badOp.alu).toBeNull();
    expect(badOp.ALUOp).toBe('X');
    expect(badOp.RegDst).toBe('X');

    const badFunct = controlOf(decodeWord(0x0000_003f));
    expect(badFunct.unknown).toBe(true);
    expect(badFunct.alu).toBeNull();
    expect(badFunct.aluName).toBe('—');
  });
});

describe('decode: field bit ranges', () => {
  it('lays out I-format fields', () => {
    expect(fieldBits(decodeWord(0x8c08_0008))).toEqual([
      { label: 'op', bits: '31:26', value: 0x23 },
      { label: 'rs', bits: '25:21', value: 0 },
      { label: 'rt', bits: '20:16', value: 8 },
      { label: 'imm', bits: '15:0', value: 8 },
    ]);
  });

  it('lays out R-format fields', () => {
    expect(fieldBits(decodeWord(0x0042_8020))).toEqual([
      { label: 'op', bits: '31:26', value: 0 },
      { label: 'rs', bits: '25:21', value: 2 },
      { label: 'rt', bits: '20:16', value: 2 },
      { label: 'rd', bits: '15:11', value: 16 },
      { label: 'shamt', bits: '10:6', value: 0 },
      { label: 'funct', bits: '5:0', value: 0x20 },
    ]);
  });

  it('lays out J-format fields', () => {
    expect(fieldBits(decodeWord(0x0800_0009))).toEqual([
      { label: 'op', bits: '31:26', value: 2 },
      { label: 'target', bits: '25:0', value: 9 },
    ]);
  });
});

describe('session: mips-decode panel', () => {
  it('is a stable html panel placed right after registers', async () => {
    const s = mipsKernel.createSession();
    await s.load('.text\nlw $t0,8($s0)\n');
    const panels = s.state();
    expect(panels[0]!.id).toBe('registers');
    const panel = panels[1]!;
    expect(panel.kind).toBe('html');
    expect(panel.id).toBe('mips-decode');
    expect(panel.title).toBe('Instruction · decode + control');
    expect(s.state()[1]!.id).toBe('mips-decode');
    s.dispose();
  });

  it('shows word, fields, nine signals, ALU op and the effective address after a step', async () => {
    const s = mipsKernel.createSession();
    await s.load('.data\nbuf: .word 1,2,3\n.text\nla $s0,buf\nlw $t0,8($s0)\n');
    expect((await s.step()).ran).toBe(true); // la → lui
    expect((await s.step()).ran).toBe(true); // la → ori
    expect((await s.step()).ran).toBe(true); // lw
    const { html } = htmlPanel(s.state());
    expect(html).toContain('0x8e080008');
    expect(html).toContain('<td class="mips-field-name">rs</td>');
    expect(html).toContain('<td class="mips-field-bits">[25:21]</td>');
    expect(html).toContain('<td class="mips-field-val">16</td>');
    for (const name of SIGNALS) {
      expect(html).toContain(`<span class="mips-sig-name">${name}</span>`);
    }
    expect(html).toContain('<span class="mips-sig-name">ALU</span>');
    expect(html).toContain('add 0x2');
    expect(html).toContain('effective address $s0 + 8');
    expect(html).toContain('lw $t0,8($s0)');
    s.dispose();
  });

  it('decodes the Lab 3 lw word 0x8c080008 (base $zero, not $s0)', async () => {
    const s = mipsKernel.createSession();
    await s.load('.text\nlw $t0,8($zero)\n');
    await s.step();
    const { html } = htmlPanel(s.state());
    expect(html).toContain('0x8c080008');
    expect(html).toContain('effective address $zero + 8');
    s.dispose();
  });

  it('shows the branch target for beq', async () => {
    const s = mipsKernel.createSession();
    await s.load('.text\nbeq $t0,$t1,next\nadd $t2,$t3,$t4\nnext: add $t5,$t6,$t7\n');
    await s.step();
    const { html } = htmlPanel(s.state());
    expect(html).toContain('0x11090001');
    expect(html).toContain('branch target 0x00400008');
    s.dispose();
  });

  it('shows the jump target for j', async () => {
    const s = mipsKernel.createSession();
    await s.load('.text\nj next\nadd $t2,$t3,$t4\nnext: add $t5,$t6,$t7\n');
    await s.step();
    const { html } = htmlPanel(s.state());
    expect(html).toContain('0x08100002');
    expect(html).toContain('jump target 0x00400008');
    s.dispose();
  });

  it('shows PC + 4 for a plain R-type', async () => {
    const s = mipsKernel.createSession();
    await s.load('.text\nadd $t0,$t1,$t2\n');
    await s.step();
    const { html } = htmlPanel(s.state());
    expect(html).toContain('next PC: PC + 4');
    s.dispose();
  });

  it('renders one exact control row per instruction and highlights the current one', async () => {
    const s = mipsKernel.createSession();
    await s.load('.text\ntop: add $t0,$t1,$t2\nlw $t0,8($s0)\nsw $t0,4($s0)\nbeq $t0,$t1,top\nj top\n');
    expect((await s.step()).ran).toBe(true);
    const { html } = htmlPanel(s.state());

    expect((html.match(/<tr class="mips-row/g) ?? []).length).toBe(5);
    expect((html.match(/mips-current/g) ?? []).length).toBe(1);

    const rows = [
      expectedRow(1, 0x0040_0000, 0x012a_4020, 'add $t0,$t1,$t2', 0x00,
        ['1', '0', '0', '1', '0', '0', '0', '0', '10'], 0x20, 'add 0x2', true),
      expectedRow(2, 0x0040_0004, 0x8e08_0008, 'lw $t0,8($s0)', 0x23,
        ['0', '1', '1', '1', '1', '0', '0', '0', '00'], 0x08, 'add 0x2'),
      expectedRow(3, 0x0040_0008, 0xae08_0004, 'sw $t0,4($s0)', 0x2b,
        ['X', '1', 'X', '0', '0', '1', '0', '0', '00'], 0x04, 'add 0x2'),
      expectedRow(4, 0x0040_000c, 0x1109_fffc, 'beq $t0,$t1,top', 0x04,
        ['X', '0', 'X', '0', '0', '0', '1', '0', '01'], 0x3c, 'sub 0x6'),
      expectedRow(5, 0x0040_0010, 0x0810_0000, 'j top', 0x02,
        ['X', 'X', 'X', '0', '0', '0', '0', '1', 'XX'], 0x00, '—'),
    ];
    for (const row of rows) expect(html).toContain(row);
    s.dispose();
  });

  it('escapes source text in both the detail and the table', async () => {
    const s = mipsKernel.createSession();
    await s.load(".text\nli $a0, '<'\n");
    const { html } = htmlPanel(s.state());
    expect(html).toContain("li $a0, '&lt;'");
    expect(html).not.toContain("li $a0, '<'");
    s.dispose();
  });
});
