// ── Native plugin instance (wasmtime) ────────────
//
// Native twin of `PluginInstance` in
// `packages/plugin-toolchain/src/runtime.ts`: one store (own memory, own
// budget) per modifier instance, the same imports (`env.memory`,
// `env.abort`, `pm.budget`, `pm.log`), the same buffer protocol through
// `pm_alloc` and the same budget accounting. Any deviation from the JS
// runtime breaks parity (ADR 0005 D9), so keep both in lockstep.

use wasmtime::{
    Caller, Extern, ExternType, Func, Instance, Memory, MemoryType, Module, ResourceLimiter, Store, Trap, TypedFunc,
};

use crate::runtime::{CTX_FIELDS, SAMPLE_FIELDS};
use super::RuntimeConfig;

// ── ABI constants ────────────────────────────────

/// `pm_abi_version()` of modules this host loads: major × 100 + minor (1.3).
pub const ABI_VERSION: i32 = 103;
/// Imports a plugin module may declare.
pub const ALLOWED_IMPORTS: [&str; 4] = ["env.abort", "env.memory", "pm.budget", "pm.log"];
/// Bytes per wasm page.
const PAGE_BYTES: usize = 65_536;
/// Arity slot of the frame context.
const CTX_ARITY: usize = 4;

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
}

// ── Store state ──────────────────────────────────

/// Per-store host state: budget, pending host trap, buffered logs, limits.
pub(super) struct HostState {
    /// Remaining `pm.budget` calls (the JS runtime's `budget.left`).
    budget: i64,
    /// Set by a host function right before it fails the call, so the caller
    /// can report the exact reason (budget / abort) and message.
    pending: Option<PluginTrap>,
    /// `pm.log` messages of the running call (emitted after it returns, so
    /// the event sink never runs inside wasm or under the runtime lock).
    pub(super) logs: Vec<String>,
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

    fn instances(&self) -> usize {
        1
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
    pub(super) fn create(module: &Module, cfg: &RuntimeConfig) -> Result<Self, PluginTrap> {
        let bad = forbidden_imports(module);
        if !bad.is_empty() {
            return Err(PluginTrap::trap(format!("forbidden imports: {}", bad.join(", "))));
        }
        let engine = module.engine();
        let mut store = Store::new(
            engine,
            HostState { budget: cfg.start_budget, pending: None, logs: Vec::new(), memory: None, max_pages: cfg.max_pages },
        );
        store.limiter(|s| s as &mut dyn ResourceLimiter);
        let deadline_ticks = cfg.deadline_ticks();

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
                ("pm", "budget") => Func::wrap(&mut store, host_budget).into(),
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
        self.store.data_mut().budget = i64::MAX;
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
        self.store.data_mut().budget = self.budget_base;
        self.store.set_epoch_deadline(self.deadline_ticks);
        f.call(&mut self.store, (region.ptr as i32, params.len() as i32)).map_err(|e| classify(&mut self.store, e))
    }

    /// Renders `count` samples of one frame (`ctx` = CTX_FIELDS f32,
    /// `samples` = count × SAMPLE_FIELDS f32) and writes count × arity f32
    /// into `out`.
    ///
    /// Calls `pm_render` once per chunk of at most `chunk_samples` samples
    /// (the ctx rewritten before each), so the buffers in plugin memory stay
    /// small at any sample count. The budget (`budget_base +
    /// budget_per_sample × count`) is set once per frame and shared by the
    /// chunks; the runaway deadline applies per call, as before. Mirrors
    /// `PluginInstance.render` in the JS runtime.
    pub(super) fn render(&mut self, ctx: &[f32], samples: &[f32], count: usize, out: &mut [f32]) -> Result<(), PluginTrap> {
        if count == 0 {
            return Ok(());
        }
        let arity = js_arity(ctx.get(CTX_ARITY).copied());
        let chunk = count.min(self.chunk_samples);
        let ctx_r = self.ensure(self.ctx_region, CTX_FIELDS)?;
        self.ctx_region = Some(ctx_r);
        let sample_r = self.ensure(self.sample_region, chunk * SAMPLE_FIELDS)?;
        self.sample_region = Some(sample_r);
        let out_r = self.ensure(self.out_region, chunk * arity)?;
        self.out_region = Some(out_r);
        // After the allocations (they run with an unlimited budget).
        self.store.data_mut().budget = self.budget_base + self.budget_per_sample * count as i64;
        let ctx = &ctx[..CTX_FIELDS.min(ctx.len())];
        let mut start = 0;
        while start < count {
            let n = chunk.min(count - start);
            let from = (start * SAMPLE_FIELDS).min(samples.len());
            let to = ((start + n) * SAMPLE_FIELDS).min(samples.len());
            self.write_f32(ctx_r.ptr, ctx)?;
            self.write_f32(sample_r.ptr, &samples[from..to])?;
            self.store.set_epoch_deadline(self.deadline_ticks);
            self.render_fn
                .call(&mut self.store, (ctx_r.ptr as i32, sample_r.ptr as i32, n as i32, out_r.ptr as i32))
                .map_err(|e| classify(&mut self.store, e))?;
            // Read after the call: the plugin may have grown its memory.
            let range = start * arity..(start + n) * arity;
            if out.len() < range.end {
                return Err(PluginTrap::trap("trap: output buffer too small"));
            }
            self.read_f32(out_r.ptr, &mut out[range])?;
            start += n;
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
        for (v, chunk) in out.iter_mut().zip(data[range].chunks_exact(4)) {
            *v = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        Ok(())
    }
}

// ── Helpers ──────────────────────────────────────

/// `Math.max(1, Math.round(ctx[arity] ?? 1))` (JS rounds .5 towards +∞).
fn js_arity(v: Option<f32>) -> usize {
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

/// `pm.budget()`: one unit per function entry / loop iteration.
fn host_budget(mut caller: Caller<'_, HostState>) -> wasmtime::Result<()> {
    let state = caller.data_mut();
    state.budget = state.budget.saturating_sub(1);
    if state.budget < 0 {
        return Err(fail(&mut caller, PluginTrap::new(TrapReason::Budget, "iteration budget exceeded (infinite loop?)")));
    }
    Ok(())
}

/// `pm.log(ptr, len)`: UTF-8 text (lossy), buffered until the call returns.
fn host_log(mut caller: Caller<'_, HostState>, ptr: i32, len: i32) -> wasmtime::Result<()> {
    let mem = memory_bytes(&caller);
    let (p, l) = (ptr as u32 as usize, len as u32 as usize);
    let Some(bytes) = p.checked_add(l).and_then(|end| mem.get(p..end)) else {
        return Err(fail(&mut caller, PluginTrap::trap("trap: pm.log out of bounds")));
    };
    let text = String::from_utf8_lossy(bytes).into_owned();
    caller.data_mut().logs.push(text);
    Ok(())
}
