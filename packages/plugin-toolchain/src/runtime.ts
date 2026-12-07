/**
 * Plugin instance runtime (ADR §6.6–6.8). Isomorphic and lightweight
 * (`@pixelmapper/plugin-toolchain/runtime`): used by the validation harness,
 * the engine worker bridge and the main-thread preview pool.
 *
 * Each instance owns its `WebAssembly.Memory` (max 256 pages = 16 MiB) and
 * host buffers allocated through `pm_alloc`. The only imports are
 * `env.memory`, `env.abort`, `pm.budget` (instrumentation) and `pm.log`.
 */

/** f32 slots of the frame context (ABI v1.3; slot 19 reserved). */
export const CTX_FIELDS = 20;
/** f32 slots per sample (ABI v1.3; slot 19 reserved). */
export const SAMPLE_FIELDS = 20;
/** `pm_abi_version()` of modules this host loads: major × 100 + minor (1.3). */
export const ABI_VERSION = 103;
/** Maximum memory pages of a plugin (16 MiB). */
export const MAX_PAGES = 256;
/**
 * Samples per `pm_render` call. A frame with more samples is rendered in
 * consecutive chunks (same ctx, one budget for the whole frame), so the
 * host buffers in plugin memory stay ~1.3 MB at any sample count. Safe
 * because `pm_render` is a per-sample loop over a pure `Modifier.render`
 * (ADR §6.6). Mirrored by `RuntimeConfig::chunk_samples` (wasmtime).
 */
export const RENDER_CHUNK_SAMPLES = 16_384;
/** Imports a plugin module may declare. */
export const ALLOWED_IMPORTS: readonly string[] = ['env.abort', 'env.memory', 'pm.budget', 'pm.log'];

/** Field offsets of the frame context (f32 index). */
export const CTX = {
  timeMs: 0, beatTime: 1, bpm: 2, phaseSpeed: 3, arity: 4, seedLo: 5, seedHi: 6, strength: 7,
  // ABI v1.1 (ADR A20)
  timePhase: 8, rankCount: 9, distGroupCount: 10,
  // ABI v1.2: 0 all the same, 1 spatial 2D, 2 fixture by fixture, 3 within each fixture
  spread: 11,
  // ABI v1.2: the Spatial 2D handle (normalized world coordinates)
  handleOriginX: 12, handleOriginY: 13, handleEndX: 14, handleEndY: 15,
  // ABI v1.3: room width / depth, room depth (world units), meters per world unit; 19 reserved
  worldAspect: 16, worldDepth: 17, metersPerUnit: 18,
} as const;
/** Field offsets of a sample (f32 index). */
export const SAMPLE = {
  x: 0, y: 1, phase: 2, groupIndex: 3, groupCount: 4, headIndex: 5, headCount: 6, seed: 7,
  base0: 8, base1: 9, base2: 10, channelSeedLo: 11, channelSeedHi: 12,
  // ABI v1.1 (ADR A20)
  spatial: 13, rank: 14, distGroup: 15,
  // ABI v1.3: height (world units), room coordinates 0–1; 19 reserved
  z: 16, u: 17, v: 18,
} as const;

/** Thrown when a plugin traps, aborts or exceeds its budget. */
export class PluginTrap extends Error {
  constructor(message: string, readonly reason: 'budget' | 'abort' | 'trap') {
    super(message);
    this.name = 'PluginTrap';
  }
}

/** Options of an instance. */
export interface PluginRuntimeOptions {
  /** Budget base per `pm_render` call (default 50 000). */
  budgetBase?: number;
  /** Additional budget per sample (default 2 000). */
  budgetPerSample?: number;
  /** Samples per `pm_render` call (default `RENDER_CHUNK_SAMPLES`; tests use small chunks). */
  chunkSamples?: number;
  /** Receives `pm.log` messages (rate-limited by the caller); omitted = ignored. */
  log?: (message: string) => void;
}

/** Disallowed imports of a module (empty = OK). */
export function forbiddenImports(module: WebAssembly.Module): string[] {
  return WebAssembly.Module.imports(module)
    .map(i => `${i.module}.${i.name}`)
    .filter(n => !ALLOWED_IMPORTS.includes(n));
}

/** Plugin exports of the ABI (v1.3). */
interface AbiExports {
  pm_abi_version(): number;
  pm_alloc(bytes: number): number;
  pm_prepare(params: number, count: number): void;
  pm_render(ctx: number, samples: number, count: number, out: number): void;
}

/** A buffer allocated in plugin memory. */
interface Region {
  ptr: number;
  /** Capacity in f32 slots. */
  cap: number;
}

/** Mutable budget shared between the import hooks and the instance. */
interface BudgetState {
  left: number;
}

/** Budget for module start code (top-level statements) during instantiation. */
const START_BUDGET = 1_000_000;

/** One running plugin instance. */
export class PluginInstance {
  private ctxRegion: Region | null = null;
  private sampleRegion: Region | null = null;
  private outRegion: Region | null = null;
  private paramRegion: Region | null = null;

  private constructor(
    private readonly exports: AbiExports,
    private readonly memory: WebAssembly.Memory,
    private readonly budget: BudgetState,
    private readonly opts: Required<Pick<PluginRuntimeOptions, 'budgetBase' | 'budgetPerSample' | 'chunkSamples'>>,
  ) {}

  /** Builds the import object and the budget/abort hooks. */
  private static imports(memory: WebAssembly.Memory, budget: BudgetState, log?: (m: string) => void) {
    return {
      env: {
        memory,
        abort(msgPtr: number, filePtr: number, line: number, col: number) {
          const msg = readAsString(memory, msgPtr);
          const file = readAsString(memory, filePtr);
          throw new PluginTrap(`abort: ${msg} (${file}:${line}:${col})`, 'abort');
        },
      },
      pm: {
        budget() {
          if (--budget.left < 0) throw new PluginTrap('iteration budget exceeded (infinite loop?)', 'budget');
        },
        log(ptr: number, len: number) {
          if (!log) return;
          log(new TextDecoder().decode(new Uint8Array(memory.buffer, ptr, len)));
        },
      },
    };
  }

  /** Memory for a module: its declared minimum, max 256 pages. */
  private static memoryFor(module: WebAssembly.Module): WebAssembly.Memory {
    const desc = WebAssembly.Module.imports(module).find(i => i.module === 'env' && i.name === 'memory');
    const min = (desc as unknown as { type?: { minimum?: number } })?.type?.minimum ?? 1;
    return new WebAssembly.Memory({ initial: Math.max(1, min), maximum: MAX_PAGES });
  }

  /** Validates imports and the ABI version of an instance. */
  private static check(module: WebAssembly.Module, exports: AbiExports): void {
    const bad = forbiddenImports(module);
    if (bad.length > 0) throw new PluginTrap(`forbidden imports: ${bad.join(', ')}`, 'trap');
    if (typeof exports.pm_render !== 'function' || typeof exports.pm_abi_version !== 'function') {
      throw new PluginTrap('not a pixelmapper plugin (ABI exports missing)', 'trap');
    }
    const v = exports.pm_abi_version();
    if (v !== ABI_VERSION) {
      throw new PluginTrap(`plugin ABI ${Math.floor(v / 100)}.${v % 100} is not supported (host ABI 1.3): rebuild it with the current SDK`, 'trap');
    }
  }

  /** Instantiates synchronously (workers / tests). */
  static createSync(module: WebAssembly.Module, opts: PluginRuntimeOptions = {}): PluginInstance {
    const bad = forbiddenImports(module);
    if (bad.length > 0) throw new PluginTrap(`forbidden imports: ${bad.join(', ')}`, 'trap');
    const memory = PluginInstance.memoryFor(module);
    const budget: BudgetState = { left: START_BUDGET };
    const wasm = PluginInstance.trapping(() => new WebAssembly.Instance(module, PluginInstance.imports(memory, budget, opts.log)));
    const exports = wasm.exports as unknown as AbiExports;
    PluginInstance.check(module, exports);
    return new PluginInstance(exports, memory, budget, PluginInstance.limits(opts));
  }

  /** Instantiates asynchronously (main thread). */
  static async create(module: WebAssembly.Module, opts: PluginRuntimeOptions = {}): Promise<PluginInstance> {
    const bad = forbiddenImports(module);
    if (bad.length > 0) throw new PluginTrap(`forbidden imports: ${bad.join(', ')}`, 'trap');
    const memory = PluginInstance.memoryFor(module);
    const budget: BudgetState = { left: START_BUDGET };
    let wasm: WebAssembly.Instance;
    try {
      wasm = await WebAssembly.instantiate(module, PluginInstance.imports(memory, budget, opts.log));
    }
    catch (err) {
      throw err instanceof PluginTrap ? err : new PluginTrap(`trap: ${(err as Error).message}`, 'trap');
    }
    const exports = wasm.exports as unknown as AbiExports;
    PluginInstance.check(module, exports);
    return new PluginInstance(exports, memory, budget, PluginInstance.limits(opts));
  }

  /** Budget limits with defaults. */
  private static limits(opts: PluginRuntimeOptions) {
    return {
      budgetBase: opts.budgetBase ?? 50_000,
      budgetPerSample: opts.budgetPerSample ?? 2_000,
      chunkSamples: Math.max(1, Math.floor(opts.chunkSamples ?? RENDER_CHUNK_SAMPLES)),
    };
  }

  /** Runs `fn` translating wasm errors into `PluginTrap` (static variant). */
  private static trapping<T>(fn: () => T): T {
    try {
      return fn();
    }
    catch (err) {
      if (err instanceof PluginTrap) throw err;
      throw new PluginTrap(`trap: ${(err as Error).message}`, 'trap');
    }
  }

  /** Ensures a region of at least `slots` f32 (grows by doubling). */
  private ensure(region: Region | null, slots: number): Region {
    if (region && region.cap >= slots) return region;
    const cap = Math.max(16, slots, (region?.cap ?? 0) * 2);
    this.budget.left = Number.MAX_SAFE_INTEGER; // allocation itself is trusted SDK code
    const ptr = this.exports.pm_alloc(cap * 4);
    return { ptr, cap };
  }

  /** Runs `fn` translating wasm traps into `PluginTrap`. */
  private guard<T>(fn: () => T): T {
    try {
      return fn();
    }
    catch (err) {
      if (err instanceof PluginTrap) throw err;
      throw new PluginTrap(`trap: ${(err as Error).message}`, 'trap');
    }
  }

  /** Hands params to the plugin (on load and on param change). */
  prepare(params: Float32Array): void {
    this.guard(() => {
      this.paramRegion = this.ensure(this.paramRegion, Math.max(1, params.length));
      new Float32Array(this.memory.buffer, this.paramRegion.ptr, params.length).set(params);
      this.budget.left = this.opts.budgetBase;
      this.exports.pm_prepare(this.paramRegion.ptr, params.length);
    });
  }

  /**
   * Renders `count` samples (one frame). `ctx` = CTX_FIELDS f32 (arity at
   * index 4), `samples` = count × SAMPLE_FIELDS f32. Writes count × arity f32
   * into `out` (allocated if omitted).
   *
   * Calls `pm_render` once per chunk of at most `chunkSamples` samples (the
   * ctx rewritten before each), so the buffers in plugin memory stay small
   * at any sample count. The budget is one per frame, `budgetBase +
   * budgetPerSample × count`, shared by the chunks (not reset per call).
   */
  render(ctx: Float32Array, samples: Float32Array, count: number, out?: Float32Array): Float32Array {
    const arity = Math.max(1, Math.round(ctx[CTX.arity] ?? 1));
    const result = out ?? new Float32Array(count * arity);
    if (count === 0) return result;
    return this.guard(() => {
      const chunk = Math.min(count, this.opts.chunkSamples);
      this.ctxRegion = this.ensure(this.ctxRegion, CTX_FIELDS);
      this.sampleRegion = this.ensure(this.sampleRegion, chunk * SAMPLE_FIELDS);
      this.outRegion = this.ensure(this.outRegion, chunk * arity);
      const { ctxRegion, sampleRegion, outRegion } = this;
      // After the allocations (they run with an unlimited budget).
      this.budget.left = this.opts.budgetBase + this.opts.budgetPerSample * count;
      for (let start = 0; start < count; start += chunk) {
        const n = Math.min(chunk, count - start);
        // Views per chunk: the plugin may have grown (detached) its memory.
        const buf = this.memory.buffer;
        new Float32Array(buf, ctxRegion.ptr, CTX_FIELDS).set(ctx.subarray(0, CTX_FIELDS));
        new Float32Array(buf, sampleRegion.ptr, n * SAMPLE_FIELDS).set(samples.subarray(start * SAMPLE_FIELDS, (start + n) * SAMPLE_FIELDS));
        this.exports.pm_render(ctxRegion.ptr, sampleRegion.ptr, n, outRegion.ptr);
        result.set(new Float32Array(this.memory.buffer, outRegion.ptr, n * arity), start * arity);
      }
      return result;
    });
  }
}

/** Reads an AssemblyScript string (UTF-16, byte length at ptr − 4). */
function readAsString(memory: WebAssembly.Memory, ptr: number): string {
  if (!ptr) return '';
  try {
    const bytes = new Uint32Array(memory.buffer, ptr - 4, 1)[0]!;
    return String.fromCharCode(...new Uint16Array(memory.buffer, ptr, bytes >>> 1));
  }
  catch {
    return '<unreadable>';
  }
}
