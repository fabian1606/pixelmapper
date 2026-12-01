// ── Native plugin instance (wasmtime) ────────────
//
// Native twin of `PluginInstance` in
// `packages/plugin-toolchain/src/runtime.ts`: one store (own memory, own
// budget) per modifier instance, the same imports (`env.memory`,
// `env.abort`, `pm.budget`, `pm.log`), the same buffer protocol through
// `pm_alloc` and the same budget accounting. Any deviation from the JS
// runtime breaks parity (ADR 0005 D9), so keep both in lockstep.
//
// Samples are written straight into plugin memory from a `SampleFill` and
// outputs read straight out of it (f32 in wasm memory is little-endian like
// every supported host). A parallel render (parallel.rs) runs several
// instances of one modifier on the thread pool; their stores then draw the
// frame budget in batches from one shared pool (`set_pool`).

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use wasmtime::{
    AsContextMut, Caller, Engine, Extern, ExternType, Func, Global, Instance, Memory, MemoryType, Module, ResourceLimiter, Store, Trap,
    TypedFunc, Val,
};

use crate::runtime::{Sample, SampleFill, CTX_FIELDS, SAMPLE_FIELDS};
use super::RuntimeConfig;

// Samples and outputs are reinterpreted in place (`write_samples`, `read_f32`).
#[cfg(target_endian = "big")]
compile_error!("the native plugin runtime needs a little-endian host (wasm memory is little-endian)");

// ── ABI constants ────────────────────────────────

/// `pm_abi_version()` of modules this host loads: major × 100 + minor (1.3).
pub const ABI_VERSION: i32 = 103;
/// Imports a plugin module may declare.
pub const ALLOWED_IMPORTS: [&str; 4] = ["env.abort", "env.memory", "pm.budget", "pm.log"];
/// Bytes per wasm page.
const PAGE_BYTES: usize = 65_536;
/// Arity slot of the frame context.
const CTX_ARITY: usize = 4;
/// Budget units a store takes from a shared frame budget at a time
/// (parallel renders; few atomic operations, little budget held back).
const BUDGET_BATCH: i64 = 1 << 14;
/// Message of a budget overrun (as the JS runtime's).
const BUDGET_MESSAGE: &str = "iteration budget exceeded (infinite loop?)";

// ── Budget counter ───────────────────────────────
//
// `pm.budget` runs once per loop iteration / function entry of a plugin, so
// a host function call (trampoline + unwind guard per call) cost as much as
// the plugin's own work. The counter lives in a tiny wasm module instead,
// one instance per store: `budget` decrements the global `left` (a
// wasm-to-wasm call) and only calls the host (`refill`) when it is used up,
// which takes a batch from a shared frame budget or fails the call exactly
// like the host function did (same reason and message, the failing call not
// counted).

/// WAT of the budget counter module
/// (no `$names`: they would add a name section to the assembled bytes.)
#[cfg(test)]
const BUDGET_WAT: &str = r#"(module
  (import "host" "refill" (func (result i32)))
  (global (export "left") (mut i64) (i64.const 0))
  (func (export "budget")
    (if (i64.gt_s (global.get 0) (i64.const 0))
      (then (global.set 0 (i64.sub (global.get 0) (i64.const 1))) (return)))
    (if (i32.eqz (call 0)) (then unreachable))))"#;

/// `BUDGET_WAT` assembled (wasmtime is built without the text parser; a
/// test checks both stay equal).
const BUDGET_WASM: [u8; 95] = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic, version
    0x01, 0x08, 0x02, 0x60, 0x00, 0x01, 0x7f, 0x60, 0x00, 0x00, // types: () -> i32, () -> ()
    0x02, 0x0f, 0x01, 0x04, b'h', b'o', b's', b't', 0x06, b'r', b'e', b'f', b'i', b'l', b'l', 0x00, 0x00, // import host.refill
    0x03, 0x02, 0x01, 0x01, // func budget: () -> ()
    0x06, 0x06, 0x01, 0x7e, 0x01, 0x42, 0x00, 0x0b, // global left: mut i64 = 0
    0x07, 0x11, 0x02, 0x04, b'l', b'e', b'f', b't', 0x03, 0x00, 0x06, b'b', b'u', b'd', b'g', b'e', b't', 0x00, 0x01, // exports
    0x0a, 0x1b, 0x01, 0x19, 0x00, // code: one body, no locals
    0x23, 0x00, 0x42, 0x00, 0x55, 0x04, 0x40, // if left > 0
    0x23, 0x00, 0x42, 0x01, 0x7d, 0x24, 0x00, 0x0f, 0x0b, //   left -= 1; return
    0x10, 0x00, 0x45, 0x04, 0x40, 0x00, 0x0b, // if !refill() unreachable
    0x0b, // end
];

/// Compiles the budget counter module for `engine` (once per runtime).
pub(super) fn budget_module(engine: &Engine) -> wasmtime::Result<Module> {
    Module::new(engine, BUDGET_WASM)
}

#[cfg(test)]
#[test]
fn budget_counter_bytes_match_the_wat() {
    assert_eq!(wat::parse_str(BUDGET_WAT).expect("valid wat"), BUDGET_WASM.to_vec());
}

// ── Failures ─────────────────────────────────────

/// Why a plugin call failed (mirrors `PluginTrap['reason']`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrapReason {
    /// The iteration budget (`pm.budget`) ran out.
    Budget,
    /// The plugin called `env.abort`.
    Abort,
    /// Any other trap (wasm trap, bad module, limits, timeout).
    Trap,
}

impl TrapReason {
    /// Wire name, as in the JS bridge's `plugin-error` event.
    pub fn as_str(self) -> &'static str {
        match self {
            TrapReason::Budget => "budget",
            TrapReason::Abort => "abort",
            TrapReason::Trap => "trap",
        }
    }
}

/// A failed plugin call (`PluginTrap` in the JS runtime).
#[derive(Debug, Clone, PartialEq)]
pub struct PluginTrap {
    pub reason: TrapReason,
    pub message: String,
}

impl PluginTrap {
    fn new(reason: TrapReason, message: impl Into<String>) -> Self {
        Self { reason, message: message.into() }
    }
    fn trap(message: impl Into<String>) -> Self {
        Self::new(TrapReason::Trap, message)
    }
    /// A budget overrun (`pm.budget` ran out).
    pub(super) fn budget() -> Self {
        Self::new(TrapReason::Budget, BUDGET_MESSAGE)
    }
}

// ── Store state ──────────────────────────────────

/// Per-store host state: budget, pending host trap, buffered logs, limits.
pub(super) struct HostState {
    /// Remaining `pm.budget` calls (the JS runtime's `budget.left`): the
    /// `left` global of the store's budget counter instance.
    left: Option<Global>,
    /// Budget units given to the store for the running call(s): the whole
    /// budget when it is set, plus every batch taken from `pool`; units
    /// used = `claimed − left`.
    claimed: i64,
    /// Shared frame budget of a parallel render: when `budget` runs out the
    /// store takes another batch from it, the call fails when it is empty.
    pool: Option<Arc<AtomicI64>>,
    /// Set by a host function right before it fails the call, so the caller
    /// can report the exact reason (budget / abort) and message.
    pending: Option<PluginTrap>,
    /// `pm.log` messages of the running call (emitted after it returns, so
    /// the event sink never runs inside wasm or under the runtime lock).
    pub(super) logs: Vec<String>,
    /// Budget units used when each of `logs` was written (parallel renders
    /// keep only the logs a serial call would have reached).
    log_marks: Vec<i64>,
    /// The plugin's imported memory.
    memory: Option<Memory>,
    /// Memory cap in pages (256 = 16 MiB).
    max_pages: usize,
}

impl ResourceLimiter for HostState {
    /// Caps every linear memory at `max_pages`, independent of the declared type.
    fn memory_growing(&mut self, _current: usize, desired: usize, _maximum: Option<usize>) -> wasmtime::Result<bool> {
        Ok(desired <= self.max_pages * PAGE_BYTES)
    }

    /// Plugins have no business growing tables beyond a small size.
    fn table_growing(&mut self, _current: usize, desired: usize, _maximum: Option<usize>) -> wasmtime::Result<bool> {
        Ok(desired <= 10_000)
    }

    /// The plugin and its budget counter.
    fn instances(&self) -> usize {
        2
    }

    fn memories(&self) -> usize {
        1
    }
}

// ── Instance ─────────────────────────────────────

/// A buffer allocated in plugin memory.
#[derive(Debug, Clone, Copy)]
struct Region {
    ptr: u32,
    /// Capacity in f32 slots.
    cap: usize,
}

/// One running plugin instance.
pub(super) struct PluginInstance {
    pub(super) store: Store<HostState>,
    memory: Memory,
    alloc: Option<TypedFunc<i32, i32>>,
    prepare_fn: Option<TypedFunc<(i32, i32), ()>>,
    render_fn: TypedFunc<(i32, i32, i32, i32), ()>,
    ctx_region: Option<Region>,
    sample_region: Option<Region>,
    out_region: Option<Region>,
    param_region: Option<Region>,
    budget_base: i64,
    budget_per_sample: i64,
    /// Samples per `pm_render` call (`RuntimeConfig::chunk_samples`).
    chunk_samples: usize,
    deadline_ticks: u64,
}

/// Disallowed imports of a module (empty = OK).
pub fn forbidden_imports(module: &Module) -> Vec<String> {
    module
        .imports()
        .map(|i| format!("{}.{}", i.module(), i.name()))
        .filter(|n| !ALLOWED_IMPORTS.contains(&n.as_str()))
        .collect()
}

impl PluginInstance {
    /// Instantiates `module` (`PluginInstance.createSync`): import check,
    /// memory (declared minimum, max `max_pages`), start code under the start
    /// budget, then the ABI check.
    pub(super) fn create(module: &Module, budget: &Module, cfg: &RuntimeConfig) -> Result<Self, PluginTrap> {
        let bad = forbidden_imports(module);
        if !bad.is_empty() {
            return Err(PluginTrap::trap(format!("forbidden imports: {}", bad.join(", "))));
        }
        let engine = module.engine();
        let mut store = Store::new(
            engine,
            HostState {
                left: None,
                claimed: cfg.start_budget,
                pool: None,
                pending: None,
                logs: Vec::new(),
                log_marks: Vec::new(),
                memory: None,
                max_pages: cfg.max_pages,
            },
        );
        store.limiter(|s| s as &mut dyn ResourceLimiter);
        let deadline_ticks = cfg.deadline_ticks();

        // Budget counter (start budget for the module's start code).
        let refill = Func::wrap(&mut store, host_refill);
        let counter = Instance::new(&mut store, budget, &[refill.into()]).map_err(|e| PluginTrap::trap(format!("trap: {e}")))?;
        let left = counter.get_global(&mut store, "left").ok_or_else(|| PluginTrap::trap("trap: budget counter"))?;
        let budget_fn = counter.get_func(&mut store, "budget").ok_or_else(|| PluginTrap::trap("trap: budget counter"))?;
        store.data_mut().left = Some(left);
        set_left(&mut store, cfg.start_budget);

        // Memory: the module's declared minimum (at least 1), max `max_pages`.
        let min = module
            .imports()
            .find_map(|i| match (i.module(), i.name(), i.ty()) {
                ("env", "memory", ExternType::Memory(m)) => Some(m.minimum()),
                _ => None,
            })
            .unwrap_or(1)
            .max(1);
        // `new WebAssembly.Memory` throws a RangeError here; MemoryType::new would panic.
        if min > cfg.max_pages as u64 {
            return Err(PluginTrap::trap(format!("trap: memory minimum {min} exceeds the cap of {} pages", cfg.max_pages)));
        }
        let memory = Memory::new(&mut store, MemoryType::new(min as u32, Some(cfg.max_pages as u32)))
            .map_err(|e| PluginTrap::trap(format!("trap: {e}")))?;
        store.data_mut().memory = Some(memory);

        // Imports in the module's declaration order.
        let mut imports: Vec<Extern> = Vec::new();
        for import in module.imports() {
            let ext: Extern = match (import.module(), import.name()) {
                ("env", "memory") => memory.into(),
                ("env", "abort") => Func::wrap(&mut store, host_abort).into(),
                ("pm", "budget") => budget_fn.into(),
                ("pm", "log") => Func::wrap(&mut store, host_log).into(),
                _ => unreachable!("forbidden imports were rejected above"),
            };
            imports.push(ext);
        }

        store.set_epoch_deadline(deadline_ticks);
        let instance = match Instance::new(&mut store, module, &imports) {
            Ok(i) => i,
            Err(e) => return Err(classify(&mut store, e)),
        };

        // ABI check (exports exist, version matches).
        let has_func = |store: &mut Store<HostState>, name: &str| instance.get_func(&mut *store, name).is_some();
        if !has_func(&mut store, "pm_render") || !has_func(&mut store, "pm_abi_version") {
            return Err(PluginTrap::trap("not a pixelmapper plugin (ABI exports missing)"));
        }
        let typed = |store: &mut Store<HostState>, name: &str| -> Result<TypedFunc<(), i32>, PluginTrap> {
            instance.get_typed_func::<(), i32>(&mut *store, name).map_err(|e| PluginTrap::trap(format!("trap: {e}")))
        };
        let version_fn = typed(&mut store, "pm_abi_version")?;
        store.set_epoch_deadline(deadline_ticks);
        let v = version_fn.call(&mut store, ()).map_err(|e| classify(&mut store, e))?;
        if v != ABI_VERSION {
            return Err(PluginTrap::trap(format!(
                "plugin ABI {}.{} is not supported (host ABI 1.3): rebuild it with the current SDK",
                v.div_euclid(100),
                v.rem_euclid(100)
            )));
        }
        let render_fn = instance
            .get_typed_func::<(i32, i32, i32, i32), ()>(&mut store, "pm_render")
            .map_err(|e| PluginTrap::trap(format!("trap: {e}")))?;
        let alloc = instance.get_typed_func::<i32, i32>(&mut store, "pm_alloc").ok();
        let prepare_fn = instance.get_typed_func::<(i32, i32), ()>(&mut store, "pm_prepare").ok();
        Ok(Self {
            store,
            memory,
            alloc,
            prepare_fn,
            render_fn,
            ctx_region: None,
            sample_region: None,
            out_region: None,
            param_region: None,
            budget_base: cfg.budget_base,
            budget_per_sample: cfg.budget_per_sample,
            chunk_samples: cfg.chunk_samples.max(1),
            deadline_ticks,
        })
    }

    /// Ensures a region of at least `slots` f32 (grows by doubling); the
    /// allocation itself is trusted SDK code (unlimited budget).
    fn ensure(&mut self, region: Option<Region>, slots: usize) -> Result<Region, PluginTrap> {
        if let Some(r) = region.filter(|r| r.cap >= slots) {
            return Ok(r);
        }
        let cap = 16.max(slots).max(region.map_or(0, |r| r.cap) * 2);
        let alloc = self.alloc.clone().ok_or_else(|| PluginTrap::trap("trap: pm_alloc is not exported"))?;
        self.set_budget(i64::MAX);
        self.store.set_epoch_deadline(self.deadline_ticks);
        let ptr = alloc.call(&mut self.store, (cap * 4) as i32).map_err(|e| classify(&mut self.store, e))?;
        Ok(Region { ptr: ptr as u32, cap })
    }

    /// Hands params to the plugin (on load and on param change).
    pub(super) fn prepare(&mut self, params: &[f32]) -> Result<(), PluginTrap> {
        let region = self.ensure(self.param_region, params.len().max(1))?;
        self.param_region = Some(region);
        self.write_f32(region.ptr, params)?;
        let f = self.prepare_fn.clone().ok_or_else(|| PluginTrap::trap("trap: pm_prepare is not exported"))?;
        self.set_budget(self.budget_base);
        self.store.set_epoch_deadline(self.deadline_ticks);
        f.call(&mut self.store, (region.ptr as i32, params.len() as i32)).map_err(|e| classify(&mut self.store, e))
    }

    /// Renders the `count` samples of `fill` (one frame; `ctx` =
    /// CTX_FIELDS f32) and writes count × arity f32 into `out`.
    ///
    /// Calls `pm_render` once per chunk of at most `chunk_samples` samples
    /// (the ctx rewritten before each), so the buffers in plugin memory stay
    /// small at any sample count. The budget (`budget_base +
    /// budget_per_sample × count`) is set once per frame and shared by the
    /// chunks; the runaway deadline applies per call, as before. Mirrors
    /// `PluginInstance.render` in the JS runtime.
    pub(super) fn render(&mut self, ctx: &[f32], fill: &dyn SampleFill, out: &mut [f32]) -> Result<(), PluginTrap> {
        let count = fill.count();
        if count == 0 {
            return Ok(());
        }
        let budget = self.budget_base + self.budget_per_sample * count as i64;
        self.render_from(ctx, fill, 0, count.min(self.chunk_samples), budget, out)
    }

    /// Renders samples `from..` of `fill` in consecutive chunks of `chunk`
    /// samples with `budget` units for all of them (`render`, and the
    /// serial completion of a parallel render).
    pub(super) fn render_from(&mut self, ctx: &[f32], fill: &dyn SampleFill, from: usize, chunk: usize, budget: i64, out: &mut [f32]) -> Result<(), PluginTrap> {
        let count = fill.count();
        let regions = self.regions(ctx, chunk)?;
        // After the allocations (they run with an unlimited budget).
        self.set_budget(budget);
        let ctx = &ctx[..CTX_FIELDS.min(ctx.len())];
        let arity = regions.arity;
        let mut start = from;
        while start < count {
            let n = chunk.min(count - start);
            self.call(&regions, ctx, fill, start, n)?;
            // Read after the call: the plugin may have grown its memory.
            let range = start * arity..(start + n) * arity;
            if out.len() < range.end {
                return Err(PluginTrap::trap("trap: output buffer too small"));
            }
            self.read_out(&regions, &mut out[range])?;
            start += n;
        }
        Ok(())
    }

    /// Ensures the frame buffers for chunks of up to `chunk` samples (ctx,
    /// samples, outputs, in this order; trusted allocation, unlimited budget).
    pub(super) fn regions(&mut self, ctx: &[f32], chunk: usize) -> Result<Regions, PluginTrap> {
        let arity = js_arity(ctx.get(CTX_ARITY).copied());
        let ctx_r = self.ensure(self.ctx_region, CTX_FIELDS)?;
        self.ctx_region = Some(ctx_r);
        let sample_r = self.ensure(self.sample_region, chunk * SAMPLE_FIELDS)?;
        self.sample_region = Some(sample_r);
        let out_r = self.ensure(self.out_region, chunk * arity)?;
        self.out_region = Some(out_r);
        Ok(Regions { ctx: ctx_r, samples: sample_r, out: out_r, arity })
    }

    /// One `pm_render` call over samples `start..start + n` of `fill`: ctx
    /// and samples written into plugin memory, then the call under the
    /// runaway deadline (outputs stay in plugin memory, `read_out`).
    pub(super) fn call(&mut self, r: &Regions, ctx: &[f32], fill: &dyn SampleFill, start: usize, n: usize) -> Result<(), PluginTrap> {
        self.write_f32(r.ctx.ptr, ctx)?;
        self.write_samples(r.samples.ptr, fill, start, n)?;
        self.store.set_epoch_deadline(self.deadline_ticks);
        self.render_fn
            .call(&mut self.store, (r.ctx.ptr as i32, r.samples.ptr as i32, n as i32, r.out.ptr as i32))
            .map_err(|e| classify(&mut self.store, e))
    }

    /// Copies the outputs of the last call (`out.len()` f32) out of plugin memory.
    pub(super) fn read_out(&mut self, r: &Regions, out: &mut [f32]) -> Result<(), PluginTrap> {
        self.read_f32(r.out.ptr, out)
    }

    // ── Budget and logs ───────────────────────────

    /// Sets the budget of the next call(s) (no shared pool).
    fn set_budget(&mut self, budget: i64) {
        let state = self.store.data_mut();
        state.claimed = budget;
        state.pool = None;
        set_left(&mut self.store, budget);
    }

    /// Makes the store draw its budget from `pool` (parallel render): it
    /// starts with nothing and takes batches as it goes.
    pub(super) fn set_pool(&mut self, pool: Arc<AtomicI64>) {
        let state = self.store.data_mut();
        state.claimed = 0;
        state.pool = Some(pool);
        set_left(&mut self.store, 0);
    }

    /// Detaches the shared pool and gives back the unused part of the last
    /// batch (other stores of the frame may still need it).
    pub(super) fn release_pool(&mut self) {
        let left = get_left(&mut self.store).max(0);
        let state = self.store.data_mut();
        if let Some(pool) = state.pool.take() {
            if left > 0 {
                pool.fetch_add(left, Ordering::Relaxed);
            }
        }
        state.claimed -= left;
        set_left(&mut self.store, 0);
    }

    /// Budget units used since the budget was set (or the pool attached).
    pub(super) fn used(&mut self) -> i64 {
        let left = get_left(&mut self.store).max(0);
        self.store.data().claimed - left
    }

    /// Takes the buffered `pm.log` messages with the budget units used when
    /// each was written.
    pub(super) fn take_logs(&mut self) -> Vec<(i64, String)> {
        let state = self.store.data_mut();
        let marks = std::mem::take(&mut state.log_marks);
        marks.into_iter().zip(std::mem::take(&mut state.logs)).collect()
    }

    // ── Memory access ─────────────────────────────

    /// Writes samples `start..start + n` of `fill` into plugin memory at
    /// `ptr` (bounds and alignment checked like a JS `Float32Array` view).
    fn write_samples(&mut self, ptr: u32, fill: &dyn SampleFill, start: usize, n: usize) -> Result<(), PluginTrap> {
        let data = self.memory.data_mut(&mut self.store);
        let range = f32_range(ptr, n * SAMPLE_FIELDS, data.len())?;
        let bytes = &mut data[range];
        if (bytes.as_ptr() as usize) % std::mem::align_of::<Sample>() == 0 {
            // SAFETY: the range holds exactly `n` samples' bytes, is aligned
            // for `Sample` (repr(C) [f32; 20], any bit pattern is valid) and
            // borrowed mutably for the whole write; wasm memory is
            // little-endian like the host (compile-time check above).
            let samples = unsafe { std::slice::from_raw_parts_mut(bytes.as_mut_ptr() as *mut Sample, n) };
            fill.write(start, samples);
        } else {
            let mut tmp = vec![Sample::default(); n];
            fill.write(start, &mut tmp);
            for (chunk, v) in bytes.chunks_exact_mut(4).zip(crate::runtime::samples_as_f32(&tmp)) {
                chunk.copy_from_slice(&v.to_le_bytes());
            }
        }
        Ok(())
    }

    /// Copies `values` into plugin memory at `ptr` (a `Float32Array` view in JS:
    /// 4-byte aligned and in bounds, else a RangeError → trap).
    fn write_f32(&mut self, ptr: u32, values: &[f32]) -> Result<(), PluginTrap> {
        let data = self.memory.data_mut(&mut self.store);
        let range = f32_range(ptr, values.len(), data.len())?;
        for (chunk, v) in data[range].chunks_exact_mut(4).zip(values) {
            chunk.copy_from_slice(&v.to_le_bytes());
        }
        Ok(())
    }

    /// Copies f32s at `ptr` out of plugin memory into `out`.
    fn read_f32(&mut self, ptr: u32, out: &mut [f32]) -> Result<(), PluginTrap> {
        let data = self.memory.data(&self.store);
        let range = f32_range(ptr, out.len(), data.len())?;
        let bytes = &data[range];
        if (bytes.as_ptr() as usize) % std::mem::align_of::<f32>() == 0 {
            // SAFETY: `out.len()` aligned little-endian f32 (see `write_samples`).
            out.copy_from_slice(unsafe { std::slice::from_raw_parts(bytes.as_ptr() as *const f32, out.len()) });
        } else {
            for (v, chunk) in out.iter_mut().zip(bytes.chunks_exact(4)) {
                *v = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            }
        }
        Ok(())
    }
}

/// The frame buffers of an instance in its memory (`regions`).
#[derive(Debug, Clone, Copy)]
pub(super) struct Regions {
    ctx: Region,
    samples: Region,
    out: Region,
    /// Output values per sample.
    pub(super) arity: usize,
}

// ── Helpers ──────────────────────────────────────

/// `Math.max(1, Math.round(ctx[arity] ?? 1))` (JS rounds .5 towards +∞).
pub(super) fn js_arity(v: Option<f32>) -> usize {
    let r = (v.unwrap_or(1.0) as f64 + 0.5).floor();
    if r.is_nan() || r < 1.0 { 1 } else { r as usize }
}

/// Byte range of `len` f32 at `ptr`, checked like a JS `Float32Array` view.
fn f32_range(ptr: u32, len: usize, mem_len: usize) -> Result<std::ops::Range<usize>, PluginTrap> {
    let start = ptr as usize;
    if start % 4 != 0 {
        return Err(PluginTrap::trap("trap: start offset of Float32Array should be a multiple of 4"));
    }
    let end = start.checked_add(len * 4).filter(|&e| e <= mem_len);
    end.map(|e| start..e).ok_or_else(|| PluginTrap::trap(format!("trap: invalid typed array length: {len}")))
}

/// Translates a failed call into a `PluginTrap`: a reason recorded by a host
/// function wins; an epoch interrupt is the runaway guard; anything else is
/// a plain trap.
fn classify(store: &mut Store<HostState>, err: wasmtime::Error) -> PluginTrap {
    if let Some(p) = store.data_mut().pending.take() {
        return p;
    }
    match err.downcast_ref::<Trap>() {
        Some(Trap::Interrupt) => PluginTrap::trap("trap: execution time limit exceeded (runaway plugin)"),
        Some(t) => PluginTrap::trap(format!("trap: {t}")),
        None => PluginTrap::trap(format!("trap: {err}")),
    }
}

/// Fails the running call with `trap` (recorded for `classify`).
fn fail(caller: &mut Caller<'_, HostState>, trap: PluginTrap) -> wasmtime::Error {
    let msg = trap.message.clone();
    caller.data_mut().pending = Some(trap);
    wasmtime::Error::msg(msg)
}

/// The plugin memory bytes as seen from a host call.
fn memory_bytes<'a>(caller: &'a Caller<'_, HostState>) -> &'a [u8] {
    match caller.data().memory {
        Some(m) => m.data(caller),
        None => &[],
    }
}

/// Reads an AssemblyScript string (UTF-16, byte length at ptr − 4).
fn read_as_string(mem: &[u8], ptr: u32) -> String {
    if ptr == 0 {
        return String::new();
    }
    let read = || -> Option<String> {
        let p = ptr as usize;
        let len_bytes = mem.get(p.checked_sub(4)?..p)?;
        let bytes = u32::from_le_bytes(len_bytes.try_into().ok()?) as usize;
        let units = (bytes >> 1) * 2;
        let raw = mem.get(p..p.checked_add(units)?)?;
        let utf16: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        Some(String::from_utf16_lossy(&utf16))
    };
    read().unwrap_or_else(|| "<unreadable>".to_string())
}

/// `env.abort(msg, file, line, col)`: fails the call with reason `abort`.
fn host_abort(mut caller: Caller<'_, HostState>, msg: i32, file: i32, line: i32, col: i32) -> wasmtime::Result<()> {
    let mem = memory_bytes(&caller);
    let (m, f) = (read_as_string(mem, msg as u32), read_as_string(mem, file as u32));
    let text = format!("abort: {m} ({f}:{line}:{col})");
    Err(fail(&mut caller, PluginTrap::new(TrapReason::Abort, text)))
}

/// Remaining units of the store's budget counter.
fn get_left(mut store: impl AsContextMut<Data = HostState>) -> i64 {
    let left = store.as_context().data().left;
    left.and_then(|g| g.get(&mut store).i64()).unwrap_or(0)
}

/// Sets the remaining units of the store's budget counter.
fn set_left(mut store: impl AsContextMut<Data = HostState>, v: i64) {
    if let Some(g) = store.as_context().data().left {
        // The global is a mutable i64 of this store: cannot fail.
        let _ = g.set(&mut store, Val::I64(v));
    }
}

/// `refill()`: the budget counter ran out (`pm.budget` with `left` ≤ 0). A
/// store on a shared frame budget takes the next batch (one unit of it for
/// this call) and returns 1; otherwise the budget is exhausted: the reason
/// is recorded and 0 makes the counter trap (the failing call does not
/// count: units used stay `claimed − left`).
fn host_refill(mut caller: Caller<'_, HostState>) -> i32 {
    if let Some(got) = caller.data().pool.as_deref().map(claim).filter(|&got| got > 0) {
        caller.data_mut().claimed += got;
        set_left(&mut caller, got - 1);
        return 1;
    }
    caller.data_mut().pending = Some(PluginTrap::budget());
    0
}

/// Takes up to `BUDGET_BATCH` units from a shared frame budget (0 = empty).
fn claim(pool: &AtomicI64) -> i64 {
    let mut left = pool.load(Ordering::Relaxed);
    loop {
        if left <= 0 {
            return 0;
        }
        let take = left.min(BUDGET_BATCH);
        match pool.compare_exchange_weak(left, left - take, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return take,
            Err(now) => left = now,
        }
    }
}

/// `pm.log(ptr, len)`: UTF-8 text (lossy), buffered until the call returns.
fn host_log(mut caller: Caller<'_, HostState>, ptr: i32, len: i32) -> wasmtime::Result<()> {
    let mem = memory_bytes(&caller);
    let (p, l) = (ptr as u32 as usize, len as u32 as usize);
    let Some(bytes) = p.checked_add(l).and_then(|end| mem.get(p..end)) else {
        return Err(fail(&mut caller, PluginTrap::trap("trap: pm.log out of bounds")));
    };
    let text = String::from_utf8_lossy(bytes).into_owned();
    let used = caller.data().claimed - get_left(&mut caller).max(0);
    let state = caller.data_mut();
    state.logs.push(text);
    state.log_marks.push(used);
    Ok(())
}
