import { describe, expect, it } from 'vitest';
import {
  assemble,
  ABI_NAMES,
  createMipsKernel,
  MipsMachine,
  MipsSession,
  TEXT_BASE,
  type AssembleOptions,
  type Panel,
} from '../src/index';

const DRMIPS: AssembleOptions = {
  textBase: 0,
  dataBase: 0,
  entry: 0,
  dialect: 'drmips',
};

function words(src: string, options?: AssembleOptions): number[] {
  const r = assemble(src, options);
  if (!r.ok) throw new Error(`assembly failed: ${JSON.stringify(r.errors)}`);
  return r.words.map((w) => w.word);
}

function machine(src: string, options?: AssembleOptions): MipsMachine {
  const r = assemble(src, options);
  if (!r.ok) throw new Error(`assembly failed: ${JSON.stringify(r.errors)}`);
  return new MipsMachine({ words: r.words, data: r.data }, options);
}

function reg(m: MipsMachine, name: string): number {
  return m.regs[ABI_NAMES.indexOf(name)]!;
}

function fieldValue(panels: Panel[], key: string): string | undefined {
  for (const p of panels) {
    if (p.kind !== 'fields') continue;
    const f = p.fields.find((x) => x.key === key);
    if (f !== undefined) return f.value;
  }
  return undefined;
}

const LAB3 = `
.text
        lw      $a0,8($0)
        add     $t2,$0,$a0
        sw      $a0,4($0)
        sub     $t1,$0,$a0
        or      $a1,$t2,$t1
        and     $a2,$t2,$t1
        nor     $a3,$t2,$t1
        slt     $at,$t2,$t1
        beq     $at,$0,0
        j       0x09
.data
        .word 0x8
        .word 0x5
        .word 0x6
`;

const LAB4 = `
.text
        lw      $t2,8($0)
        lw      $t1,4($0)
        add     $a0,$t2,$t1
        sub     $a1,$t2,$a0
        addi    $a2,$t2,19
        add     $v0,$t2,$t1
        nop
        nop
        nop
        sub     $v1,$t2,$v0
.data
        .word 0x9
        .word 0x7
        .word 0x9
`;

describe('assembler profiles', () => {
  it('default assemble keeps the SPIM words and addresses unchanged', () => {
    const src = `
        .text
start:  add     $t0, $t1, $t2
        lw      $t0, 8($sp)
        beq     $a0, $a1, start
        j       start
`;
    const r = assemble(src);
    if (!r.ok) throw new Error('assembly failed');
    expect(r.words.map((w) => w.word)).toEqual([
      0x012a4020,
      0x8fa80008,
      0x1085fffd,
      0x08100000,
    ]);
    expect(r.words.map((w) => w.addr)).toEqual([
      TEXT_BASE,
      TEXT_BASE + 4,
      TEXT_BASE + 8,
      TEXT_BASE + 12,
    ]);
  });

  it('drmips dialect assembles the Lab 3 fixture with word-unit operands', () => {
    expect(words(LAB3, DRMIPS)).toEqual([
      0x8c040008, // lw $a0,8($0): op 0x23, rs 0, rt 4
      0x00045020, // add $t2,$0,$a0
      0xac040004, // sw $a0,4($0): op 0x2b, rs 0, rt 4
      0x00044822, // sub $t1,$0,$a0
      0x01492825, // or $a1,$t2,$t1
      0x01493024, // and $a2,$t2,$t1
      0x01493827, // nor $a3,$t2,$t1
      0x0149082a, // slt $at,$t2,$t1
      0x10200000, // beq $at,$0,0  -> imm 0 = pc-relative word offset 0
      0x08000009, // j 0x09        -> absolute word index 9
    ]);

    const m = machine(LAB3, DRMIPS);
    expect(m.pc).toBe(0);
    // The fixture's data words are 8, 5, 6 at 0, 4, 8: lw 8($0) loads 0x6.
    for (let i = 0; i < 9; i++) m.step(); // through the taken beq
    expect(m.error).toBeNull();
    expect(reg(m, 'a0')).toBe(0x6);
    expect(reg(m, 't2')).toBe(0x6);
    expect(reg(m, 't1')).toBe(0xfffffffa);
    // beq is taken: pc + 4 + (0 << 2) = instruction 9 (the j).
    expect(m.pc).toBe(9 * 4);

    // Do not execute the self-jump. Check its target from a one-word program.
    const j = machine('.text\n        j 0x09', DRMIPS);
    j.step();
    expect(j.error).toBeNull();
    expect(j.pc).toBe(9 * 4);
  });

  it('drmips dialect runs the Lab 4 fixture from pc 0 with the data at 9/7/9', () => {
    const m = machine(LAB4, DRMIPS);
    expect(m.pc).toBe(0);
    for (let i = 0; i < 10; i++) m.step();
    expect(m.error).toBeNull();
    expect(reg(m, 't2')).toBe(9);
    expect(reg(m, 't1')).toBe(7);
    expect(reg(m, 'a0')).toBe(16);
    expect(reg(m, 'a1')).toBe(0xfffffff9); // 9 − 16 in the architectural model
    expect(reg(m, 'a2')).toBe(28);
    expect(reg(m, 'v0')).toBe(16);         // matches the pipeline answer (16)
    expect(reg(m, 'v1')).toBe(0xfffffff9); // matches the pipeline answer (−7)
  });

  it('big-endian lays out data MSB-first and reads loads/stores consistently', () => {
    const src = `
.text
        lw      $t0, 0($0)
        sw      $t0, 4($0)
        lw      $t1, 4($0)
.data
        .word 0x11223344
`;
    const r = assemble(src, { ...DRMIPS, endian: 'big' });
    if (!r.ok) throw new Error('assembly failed');
    expect(Array.from(r.data.slice(0, 4))).toEqual([0x11, 0x22, 0x33, 0x44]);

    const m = new MipsMachine({ words: r.words, data: r.data }, { ...DRMIPS, endian: 'big' });
    expect(m.readByte(0)).toBe(0x11);
    m.writeByte(1, 0xaa);
    expect(m.readByte(1)).toBe(0xaa);
    m.step(); // lw $t0,0($0)
    expect(reg(m, 't0')).toBe(0x11aa3344);
    m.step(); // sw $t0,4($0)
    expect([0, 1, 2, 3].map((i) => m.readByte(4 + i))).toEqual([0x11, 0xaa, 0x33, 0x44]);
    m.step(); // lw $t1,4($0)
    expect(reg(m, 't0')).toBe(0x11aa3344);
    expect(reg(m, 't1')).toBe(0x11aa3344);
  });

  it('reset recreates the machine with the same profile', async () => {
    const s = new MipsSession(DRMIPS);
    const loaded = await s.load(LAB4);
    expect(loaded.ok).toBe(true);
    await s.run();
    expect(fieldValue(s.state(), 'pc')).toBe('0x00000028');
    const before = fieldValue(s.state(), 'a0');

    s.reset();
    expect(fieldValue(s.state(), 'pc')).toBe('0x00000000');
    await s.run();
    expect(fieldValue(s.state(), 'a0')).toBe(before);
    expect(fieldValue(s.state(), 'v0')).toBe('0x00000010');

    expect(createMipsKernel(DRMIPS)).toMatchObject({ id: 'mips' });
  });
});
