import type { Kernel } from './types';
import type { AssembleOptions } from './asm';
import { MipsSession } from './session';

/** Build a MIPS32 kernel with an optional assembler/machine profile. */
export function createMipsKernel(options: AssembleOptions = {}): Kernel {
  return {
    id: 'mips',
    label: 'MIPS32 · interpreter',
    editorSyntax: 'asm-mips',
    features: { breakpoints: true, stepping: true },
    createSession: () => new MipsSession(options),
  };
}

/** The default MIPS32 teaching kernel: SPIM layout, little-endian. */
export const mipsKernel: Kernel = createMipsKernel();
