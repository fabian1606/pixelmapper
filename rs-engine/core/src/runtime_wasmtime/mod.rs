// ── Native modifier runtime (wasmtime) ───────────
//
// ADR 0005 D7: the native twin of the worker's plugin bridge
// (`app/utils/plugins/worker-bridge.ts`). Owns the compiled modules (compile
// cache keyed by content hash, ADR O3), the plugin table of the current
// modifiers packet and one `PluginInstance` per modifier instance key.
//
// Semantics match the JS bridge exactly: same imports, budget, memory cap
// (256 pages, also enforced by a `ResourceLimiter`), and a failed call drops
// the instance and emits `RuntimeEvent::PluginError`. Epoch interruption is
// a second, instrumentation-independent guard against runaway code.
//
// `WasmtimeRuntime` is a cheap handle (`Clone`): the host keeps one clone to
// load plugins and hands another to `EffectEngine::with_runtime`.
//
// A large frame of one modifier instance renders on the engine's thread
// pool (parallel.rs): its chunks run on a few extra instances of the same
// module, prepared with the same params, with one shared budget. The
// result, the failure and the logs equal the serial call's for any plugin
// that keeps the purity contract (see parallel.rs).

mod budget_inline;
mod instance;
mod parallel;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod parallel_tests;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use wasmtime::{Config, Engine};

use crate::runtime::{ctx_as_f32, FrameCtx, ModifierRuntime, PluginRef, RuntimeError, Sample, SampleFill};
use instance::{PluginInstance, PluginModule};
pub use instance::{forbidden_imports, PluginTrap, TrapReason, ABI_VERSION, ALLOWED_IMPORTS};

// ── Public types ─────────────────────────────────

/// A plugin module as sent with a modifiers sync (ADR 0005 D4 `PluginBlob`).
#[derive(Debug, Clone)]
pub struct PluginBlob {
    /// Content hash (`sha256:<hex>`), the compile-cache key.
    pub hash: String,
    /// The (budget-instrumented) wasm bytes.
    pub wasm: Vec<u8>,
}

/// Events for the host (`BridgeEvent` in the JS bridge).
#[derive(Debug, Clone, PartialEq)]
pub enum RuntimeEvent {
    /// A plugin failed; `instance` is `None` for load (compile) failures.
    PluginError { instance: Option<u32>, hash: String, message: String, reason: TrapReason },
    /// A `pm.log` message (rate-limited to `LOG_RATE` per plugin per second).
    PluginLog { hash: String, message: String },
}

/// Receives runtime events (called outside the runtime lock).
pub type EventSink = Arc<dyn Fn(RuntimeEvent) + Send + Sync>;

/// Limits of the runtime (defaults = the JS runtime's).
#[derive(Debug, Clone)]
pub struct RuntimeConfig {
    /// Budget per `pm_prepare` / base budget per `pm_render` call.
    pub budget_base: i64,
    /// Additional budget per rendered sample.
    pub budget_per_sample: i64,
    /// Budget for module start code during instantiation.
    pub start_budget: i64,
    /// Memory cap in wasm pages (256 = 16 MiB).
    pub max_pages: usize,
    /// Samples per `pm_render` call: a frame with more samples renders in
    /// consecutive chunks (one budget per frame), so any sample count fits
    /// the memory cap (= `RENDER_CHUNK_SAMPLES` in the JS runtime).
    pub chunk_samples: usize,
    /// Wall-time limit per plugin call (runaway guard, epoch interruption;
    /// per `pm_render` chunk).
    pub call_timeout: Duration,
    /// Epoch tick of the guard thread.
    pub epoch_tick: Duration,
    /// Frames with at least this many samples render in parallel when the
    /// engine renders on the thread pool (smaller ones stay serial).
    pub parallel_min_samples: usize,
    /// Smallest chunk of a parallel render (samples per `pm_render` call).
    pub parallel_min_chunk: usize,
}

impl Default for RuntimeConfig {
    fn default() -> Self {
        Self {
            budget_base: 50_000,
            budget_per_sample: 2_000,
            start_budget: 1_000_000,
            max_pages: 256,
            chunk_samples: RENDER_CHUNK_SAMPLES,
            call_timeout: Duration::from_secs(1),
            epoch_tick: Duration::from_millis(10),
            parallel_min_samples: PARALLEL_MIN_SAMPLES,
            parallel_min_chunk: PARALLEL_MIN_CHUNK,
        }
    }
}

impl RuntimeConfig {
    /// Epoch ticks per call (at least 1).
    fn deadline_ticks(&self) -> u64 {
        let tick = self.epoch_tick.as_nanos().max(1);
        (self.call_timeout.as_nanos() / tick).max(1) as u64
    }
}

/// Max `pm.log` messages per plugin per second (as the JS bridge).
pub const LOG_RATE: u32 = 10;
/// Default samples per `pm_render` call (`RENDER_CHUNK_SAMPLES` in
/// packages/plugin-toolchain/src/runtime.ts). 16,384 samples = 1.3 MB of
/// sample buffer in plugin memory.
pub const RENDER_CHUNK_SAMPLES: usize = 16_384;
/// Default `RuntimeConfig::parallel_min_samples` (measured with
/// `render_bench`, architecture/performance-baseline.md).
pub const PARALLEL_MIN_SAMPLES: usize = 8_192;
/// Default `RuntimeConfig::parallel_min_chunk`.
pub const PARALLEL_MIN_CHUNK: usize = 2_048;

// ── Runtime ──────────────────────────────────────

/// A live instance and the plugin it runs.
struct Bound {
    hash: String,
    plugin: PluginInstance,
    /// Module of `plugin` (helpers are instantiated from it).
    module: PluginModule,
    /// Params of the latest `prepare` (helpers are prepared with them).
    params: Vec<f32>,
    /// Bumped by every `prepare`: a helper prepared under an older one
    /// re-prepares before it renders again.
    generation: u64,
    /// Extra instances for parallel chunks, created on first use (at most
    /// pool threads − 1; `None` = not created or dropped after a failure).
    helpers: Vec<Option<parallel::Helper>>,
    /// Parallel frames and serial completions of this instance (tests).
    #[cfg(test)]
    stats: (u32, u32),
}

/// Shared state behind the handle.
struct Inner {
    engine: Engine,
    config: RuntimeConfig,
    modules: HashMap<String, PluginModule>,
    /// Plugin index → hash, from the latest modifiers sync.
    table: Vec<String>,
    /// Hashes that must not run (suspended by the watchdog).
    suspended: HashSet<String>,
    instances: HashMap<u32, Bound>,
    sink: EventSink,
    /// Log rate limiting: hash → (second, count).
    log_budget: HashMap<String, (u64, u32)>,
}

/// Native `ModifierRuntime` running content plugins with wasmtime.
#[derive(Clone)]
pub struct WasmtimeRuntime {
    inner: Arc<Mutex<Inner>>,
}

impl std::fmt::Debug for WasmtimeRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WasmtimeRuntime").finish_non_exhaustive()
    }
}

/// Default event sink: stderr with a prefix.
fn stderr_sink(event: RuntimeEvent) {
    match event {
        RuntimeEvent::PluginError { instance, hash, message, reason } => {
            eprintln!("[pm-plugin] error ({}) {hash} instance {instance:?}: {message}", reason.as_str())
        }
        RuntimeEvent::PluginLog { hash, message } => eprintln!("[pm-plugin] {hash}: {message}"),
    }
}

impl WasmtimeRuntime {
    /// Runtime with the default limits.
    pub fn new() -> Result<Self, RuntimeError> {
        Self::with_config(RuntimeConfig::default())
    }

    /// Runtime with custom limits. Starts the epoch guard thread (it ends
    /// when the engine and every module are dropped).
    pub fn with_config(config: RuntimeConfig) -> Result<Self, RuntimeError> {
        let mut wcfg = Config::new();
        wcfg.epoch_interruption(true);
        // Cranelift inlines the plugin's own calls (the SDK's `pm_render`
        // loop → `Modifier.render` → helpers): no call, prologue and epoch
        // check per sample. Same float operations, so the same output.
        wcfg.compiler_inlining(wasmtime::Inlining::Yes);
        let engine = Engine::new(&wcfg).map_err(|e| RuntimeError::Trap(format!("wasmtime engine: {e}")))?;
        let weak = engine.weak();
        let tick = config.epoch_tick;
        std::thread::Builder::new()
            .name("pm-plugin-epoch".into())
            .spawn(move || {
                while let Some(e) = weak.upgrade() {
                    e.increment_epoch();
                    drop(e);
                    std::thread::sleep(tick);
                }
            })
            .map_err(|e| RuntimeError::Trap(format!("epoch thread: {e}")))?;
        let inner = Inner {
            engine,
            config,
            modules: HashMap::new(),
            table: Vec::new(),
            suspended: HashSet::new(),
            instances: HashMap::new(),
            sink: Arc::new(stderr_sink),
            log_budget: HashMap::new(),
        };
        Ok(Self { inner: Arc::new(Mutex::new(inner)) })
    }

    /// Routes events (plugin errors, logs) to `sink` instead of stderr.
    pub fn set_event_sink(&self, sink: impl Fn(RuntimeEvent) + Send + Sync + 'static) {
        self.lock().sink = Arc::new(sink);
    }

    // ── Plugin table ──────────────────────────────

    /// Compiles and caches a module (idempotent per hash). A failure is
    /// returned and emitted as a `PluginError` with no instance.
    pub fn load(&self, hash: &str, wasm: &[u8]) -> Result<(), RuntimeError> {
        let mut events = Vec::new();
        let r = self.with(&mut events, |inner, events| inner.load(hash, wasm, events));
        self.emit(events);
        r
    }

    /// Like [`load`](Self::load), but compiles without holding the runtime
    /// lock, so a host can compile on another thread while the engine keeps
    /// rendering (a native host's render thread never waits for cranelift).
    /// Idempotent per hash; a failure is returned and emitted like `load`.
    pub fn compile(&self, hash: &str, wasm: &[u8]) -> Result<(), RuntimeError> {
        let engine = {
            let inner = self.lock();
            if inner.modules.contains_key(hash) {
                return Ok(());
            }
            inner.engine.clone()
        };
        match PluginModule::compile(&engine, wasm) {
            Ok(m) => {
                self.lock().modules.entry(hash.to_string()).or_insert(m);
                Ok(())
            }
            Err(e) => {
                let message = format!("compile failed: {e}");
                self.emit(vec![RuntimeEvent::PluginError { instance: None, hash: hash.to_string(), message: message.clone(), reason: TrapReason::Trap }]);
                Err(RuntimeError::Trap(message))
            }
        }
    }

    /// Drops a module and every instance running it.
    pub fn unload(&self, hash: &str) {
        let mut inner = self.lock();
        inner.modules.remove(hash);
        inner.instances.retain(|_, b| b.hash != hash);
    }

    /// True when the module is compiled and cached.
    pub fn has(&self, hash: &str) -> bool {
        self.lock().modules.contains_key(hash)
    }

    /// Sets the plugin table of the current modifiers packet (`PluginRef` → hash).
    pub fn set_table<S: AsRef<str>>(&self, hashes: &[S]) {
        self.lock().table = hashes.iter().map(|h| h.as_ref().to_string()).collect();
    }

    /// Modifiers sync: loads every blob not cached yet (by hash) and makes
    /// the blobs, in order, the plugin table. Call before dispatching the
    /// modifiers packet (0x16). Returns the number of newly compiled modules.
    pub fn sync_plugins(&self, plugins: &[PluginBlob]) -> usize {
        let mut events = Vec::new();
        let compiled = self.with(&mut events, |inner, events| {
            let mut n = 0;
            for p in plugins {
                if !inner.modules.contains_key(&p.hash) && inner.load(&p.hash, &p.wasm, events).is_ok() {
                    n += 1;
                }
            }
            inner.table = plugins.iter().map(|p| p.hash.clone()).collect();
            n
        });
        self.emit(events);
        compiled
    }

    /// Marks hashes as suspended (an empty list clears); drops their instances.
    pub fn set_suspended<S: AsRef<str>>(&self, hashes: &[S]) {
        let mut inner = self.lock();
        inner.suspended = hashes.iter().map(|h| h.as_ref().to_string()).collect();
        let Inner { suspended, instances, .. } = &mut *inner;
        instances.retain(|_, b| !suspended.contains(&b.hash));
    }

    /// Number of cached modules (diagnostics, tests).
    pub fn module_count(&self) -> usize {
        self.lock().modules.len()
    }

    /// Number of live instances (diagnostics, tests).
    pub fn instance_count(&self) -> usize {
        self.lock().instances.len()
    }

    /// Hash of the plugin `instance` runs, if it is live.
    pub fn instance_hash(&self, instance: u32) -> Option<String> {
        self.lock().instances.get(&instance).map(|b| b.hash.clone())
    }

    // ── Helpers ───────────────────────────────────

    /// Locks the state (a panic inside a call never leaves it inconsistent
    /// enough to matter, so poisoning is ignored).
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Runs `f` under the lock, collecting events for `emit`.
    fn with<R>(&self, events: &mut Vec<RuntimeEvent>, f: impl FnOnce(&mut Inner, &mut Vec<RuntimeEvent>) -> R) -> R {
        f(&mut self.lock(), events)
    }

    /// Delivers events to the sink outside the lock (the sink may call back).
    fn emit(&self, events: Vec<RuntimeEvent>) {
        if events.is_empty() {
            return;
        }
        let sink = self.lock().sink.clone();
        for e in events {
            sink(e);
        }
    }
}

impl Inner {
    /// Compiles `wasm` into the cache under `hash`.
    fn load(&mut self, hash: &str, wasm: &[u8], events: &mut Vec<RuntimeEvent>) -> Result<(), RuntimeError> {
        if self.modules.contains_key(hash) {
            return Ok(());
        }
        match PluginModule::compile(&self.engine, wasm) {
            Ok(m) => {
                self.modules.insert(hash.to_string(), m);
                Ok(())
            }
            Err(e) => {
                let message = format!("compile failed: {e}");
                events.push(RuntimeEvent::PluginError {
                    instance: None,
                    hash: hash.to_string(),
                    message: message.clone(),
                    reason: TrapReason::Trap,
                });
                Err(RuntimeError::Trap(message))
            }
        }
    }

    /// Drops a failed instance and reports it.
    fn fail(&mut self, instance: u32, hash: &str, trap: PluginTrap, events: &mut Vec<RuntimeEvent>) -> RuntimeError {
        self.instances.remove(&instance);
        events.push(RuntimeEvent::PluginError {
            instance: Some(instance),
            hash: hash.to_string(),
            message: trap.message.clone(),
            reason: trap.reason,
        });
        RuntimeError::Trap(trap.message)
    }

    /// Moves buffered `pm.log` messages of `instance` into `events` (rate-limited).
    fn drain_logs(&mut self, instance: u32, events: &mut Vec<RuntimeEvent>) {
        let Some(b) = self.instances.get_mut(&instance) else { return };
        let logs: Vec<String> = b.plugin.take_logs().into_iter().map(|(_, m)| m).collect();
        let hash = b.hash.clone();
        self.push_logs(&hash, logs, events);
    }

    /// Turns `pm.log` messages of plugin `hash` into events (rate-limited).
    fn push_logs(&mut self, hash: &str, logs: Vec<String>, events: &mut Vec<RuntimeEvent>) {
        if logs.is_empty() {
            return;
        }
        let hash = hash.to_string();
        let second = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs());
        for message in logs {
            let entry = self.log_budget.entry(hash.clone()).or_insert((second, 0));
            if entry.0 != second {
                *entry = (second, 0);
            }
            entry.1 += 1;
            if entry.1 > LOG_RATE {
                continue;
            }
            events.push(RuntimeEvent::PluginLog { hash: hash.clone(), message });
        }
    }

    /// `WorkerPluginBridge.prepare`.
    fn prepare(&mut self, instance: u32, plugin: PluginRef, params: &[f32], events: &mut Vec<RuntimeEvent>) -> Result<(), RuntimeError> {
        let Some(hash) = self.table.get(plugin as usize).cloned() else { return Err(RuntimeError::NotLoaded) };
        if self.suspended.contains(&hash) {
            return Err(RuntimeError::NotLoaded);
        }
        let Some(module) = self.modules.get(&hash).cloned() else {
            // Not loaded yet; the host retries after loading (`retry_disabled`).
            return Err(RuntimeError::NotLoaded);
        };
        if self.instances.get(&instance).is_none_or(|b| b.hash != hash) {
            match PluginInstance::create(&module, &self.config) {
                Ok(plugin) => {
                    let bound = Bound {
                        hash: hash.clone(),
                        plugin,
                        module,
                        params: Vec::new(),
                        generation: 0,
                        helpers: Vec::new(),
                        #[cfg(test)]
                        stats: (0, 0),
                    };
                    self.instances.insert(instance, bound);
                }
                Err(trap) => return Err(self.fail(instance, &hash, trap, events)),
            }
        }
        let result = self.instances.get_mut(&instance).map(|b| {
            // Helpers follow on their next render (`generation`).
            b.params = params.to_vec();
            b.generation += 1;
            b.plugin.prepare(params)
        });
        self.drain_logs(instance, events);
        match result {
            Some(Err(trap)) => Err(self.fail(instance, &hash, trap, events)),
            _ => Ok(()),
        }
    }

    /// `WorkerPluginBridge.render`. With `parallel` (the engine renders on
    /// the thread pool), a frame of at least `parallel_min_samples` samples
    /// is spread over the pool (parallel.rs); same result either way.
    fn render(&mut self, instance: u32, ctx: &[f32], fill: &dyn SampleFill, out: &mut [f32], parallel: bool, events: &mut Vec<RuntimeEvent>) -> Result<(), RuntimeError> {
        let Some(b) = self.instances.get_mut(&instance) else { return Err(RuntimeError::NotLoaded) };
        let threads = if parallel { crate::engine::par::threads() } else { 1 };
        let count = fill.count();
        let arity = instance::js_arity(ctx.get(crate::runtime::ctx::ARITY).copied());
        // An output buffer that is too small fails inside the serial loop (after a call).
        let split = threads > 1 && count >= self.config.parallel_min_samples.max(1) && out.len() >= count * arity;
        let (result, logs) = if split {
            parallel::render(b, &self.config, ctx, fill, out, threads)
        } else {
            let r = b.plugin.render(ctx, fill, out);
            (r, b.plugin.take_logs().into_iter().map(|(_, m)| m).collect())
        };
        let hash = b.hash.clone();
        self.push_logs(&hash, logs, events);
        result.map_err(|trap| self.fail(instance, &hash, trap, events))
    }
}

// ── ModifierRuntime ──────────────────────────────

impl ModifierRuntime for WasmtimeRuntime {
    fn prepare(&mut self, instance: u32, plugin: PluginRef, params: &[f32]) -> Result<(), RuntimeError> {
        let mut events = Vec::new();
        let r = self.with(&mut events, |inner, events| inner.prepare(instance, plugin, params, events));
        self.emit(events);
        r
    }

    /// Serial (tests, direct callers): the engine uses `render_fill`.
    fn render(&mut self, instance: u32, ctx: &FrameCtx, samples: &[Sample], _arity: usize, out: &mut [f32]) -> Result<(), RuntimeError> {
        let mut events = Vec::new();
        let r = self.with(&mut events, |inner, events| inner.render(instance, ctx_as_f32(ctx), &samples, out, false, events));
        self.emit(events);
        r
    }

    fn render_fill(&mut self, instance: u32, ctx: &FrameCtx, fill: &dyn SampleFill, _arity: usize, out: &mut [f32], parallel: bool) -> Option<Result<(), RuntimeError>> {
        let mut events = Vec::new();
        let r = self.with(&mut events, |inner, events| inner.render(instance, ctx_as_f32(ctx), fill, out, parallel, events));
        self.emit(events);
        Some(r)
    }

    /// Every chunk's outputs are read back from plugin memory on success.
    fn fill_writes_every_output(&self) -> bool {
        true
    }

    fn release(&mut self, instance: u32) {
        self.lock().instances.remove(&instance);
    }
}
