import type { Kernel } from './types';
import { PythonSession } from './session';
import { setVendorBase } from './vendor';

/** Create a Python kernel, optionally configuring where the vendored Pyodide assets are served. */
export function createPythonKernel(opts?: { vendorBase?: string }): Kernel {
  if (opts?.vendorBase !== undefined) setVendorBase(opts.vendorBase);
  return {
    id: 'python',
    label: 'Python · Pyodide',
    editorSyntax: 'python',
    features: { stepping: true, breakpoints: false },
    createSession: () => new PythonSession(),
  };
}

/** The Python kernel: real CPython 3.14 on WebAssembly (Pyodide).
 *
 *  `stepping: true` — Step executes exactly one top-level statement and
 *  pauses before the next, reporting its source line; Run executes the
 *  statements from the cursor as one engine job under the line hook. The
 *  x-ray the hook leaves behind (event timeline with live values, executed
 *  lines with counts, flow summary, expression results, traceback, grouped
 *  variables, every frame's locals, declared-vs-observed types) is the
 *  under-the-hood view.
 *
 *  Breakpoints are not offered: the hook cannot be asked to halt *before* a
 *  statement ahead of time without tracing every line, so a breakpoint would
 *  only ever pause between statements — exactly what Step does. */
export const pythonKernel: Kernel = createPythonKernel();
