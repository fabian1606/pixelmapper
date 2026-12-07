/**
 * Allocation scan of a compiled plugin (runtime choice, see `compile.ts`).
 *
 * Answers one question about a module: can a call of the export `name`
 * reach the memory allocator? AssemblyScript's allocator (TLSF, behind
 * `__new` / `__alloc` / `heap.alloc`) is the only code of a plugin that
 * grows memory, and its call graph always contains the `memory.grow` of
 * `growMemory` — so an export whose static call graph contains no
 * `memory.grow` never allocates. An indirect call (`call_indirect`,
 * `call_ref`) or a function reference on the way counts as "may allocate"
 * (conservative: it may reach any function, the allocator included).
 * Imported functions are host functions (`pm.budget`, `pm.log`,
 * `env.abort`) and do not allocate in plugin memory.
 */
import binaryen from 'binaryen';
import { CHILD_ARRAY_FIELDS, CHILD_FIELDS, LEAF_IDS } from './instrument';

/** What one function body contains. */
interface Body {
  /** Direct callees (function names). */
  calls: string[];
  /** An indirect call or a function reference. */
  indirect: boolean;
  /** A `memory.grow`. */
  grows: boolean;
}

/** Ids of call / reference expressions (some are missing in older binaryen builds). */
const ids = binaryen as unknown as Record<string, number | undefined>;

/** Scans one function body (iterative DFS over every child expression). */
function scanBody(root: number): Body {
  const body: Body = { calls: [], indirect: false, grows: false };
  const stack = [root];
  while (stack.length > 0) {
    const expr = stack.pop()!;
    if (!expr) continue;
    const id = binaryen.getExpressionId(expr);
    if (id === binaryen.MemoryGrowId) body.grows = true;
    if (id === ids.CallIndirectId || id === ids.CallRefId) body.indirect = true;
    if (LEAF_IDS.has(id)) {
      // `ref.func` is a leaf that still takes a function's address.
      if (id === ids.RefFuncId) body.indirect = true;
      continue;
    }
    const info = binaryen.getExpressionInfo(expr) as unknown as (Record<string, unknown> & { id: number }) | undefined;
    if (!info) continue;
    if (id === binaryen.CallId && typeof info.target === 'string') body.calls.push(info.target);
    for (const f of CHILD_FIELDS) {
      const v = info[f];
      // Call.target is a function name (string); only numbers are expressions.
      if (typeof v === 'number' && v !== 0) stack.push(v);
    }
    if (info.id === binaryen.MemoryInitId && typeof info.offset === 'number') stack.push(info.offset);
    for (const f of CHILD_ARRAY_FIELDS) {
      const arr = info[f];
      if (Array.isArray(arr)) for (const c of arr) if (typeof c === 'number' && c !== 0) stack.push(c);
    }
  }
  return body;
}

/**
 * True when no call of the export `name` can reach `memory.grow` (i.e. the
 * allocator). False when it can, or when the export is missing.
 */
export function exportNeverAllocates(wasm: Uint8Array, name: string): boolean {
  const mod = binaryen.readBinary(wasm);
  try {
    mod.setFeatures(binaryen.Features.All);
    const exp = mod.getExport(name);
    if (!exp) return false;
    const start = binaryen.getExportInfo(exp).value;
    // Bodies by function name (imports have none).
    const bodies = new Map<string, Body>();
    for (let i = 0; i < mod.getNumFunctions(); i++) {
      const info = binaryen.getFunctionInfo(mod.getFunctionByIndex(i));
      if (!info.module && info.body) bodies.set(info.name, scanBody(info.body));
    }
    const seen = new Set<string>();
    const todo = [start];
    while (todo.length > 0) {
      const fn = todo.pop()!;
      if (seen.has(fn)) continue;
      seen.add(fn);
      const body = bodies.get(fn);
      if (!body) continue;
      if (body.grows || body.indirect) return false;
      todo.push(...body.calls);
    }
    return true;
  }
  finally {
    mod.dispose();
  }
}
