// ── WasmtimeRuntime tests ────────────────────────
//
// Hand-written WAT plugins exercising the bridge semantics: buffer protocol,
// budget, traps, abort, memory cap, runaway guard, logs, plugin replacement,
// release, suspension and the compile cache. Parity with the JS bridge on
// real plugins is covered by `tests/parity.rs`.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::*;
use crate::runtime::{FrameCtx, ModifierRuntime, RuntimeError, Sample, CTX_FIELDS};

// ── Helpers ──────────────────────────────────────

/// A minimal ABI 1.3 plugin. `render` / `prepare` are WAT bodies; locals:
/// render `$ctx $s $n $out` (+ `$i`), prepare `$ptr $n`. Global `$p0` holds
/// the first param, `$calls` counts renders. `extra` adds module fields.
fn plugin(render: &str, prepare: &str, extra: &str) -> Vec<u8> {
    let src = format!(
        r#"(module
  (import "env" "memory" (memory 1))
  (import "env" "abort" (func $abort (param i32 i32 i32 i32)))
  (import "pm" "budget" (func $budget))
  (import "pm" "log" (func $log (param i32 i32)))
  (global $heap (mut i32) (i32.const 1024))
  (global $p0 (mut f32) (f32.const 0))
  (global $calls (mut f32) (f32.const 0))
  ;; AssemblyScript string "hello" (byte length 10 at ptr - 4) at 32, UTF-8 "hello" at 64.
  (data (i32.const 28) "\0a\00\00\00h\00e\00l\00l\00o\00")
  (data (i32.const 64) "hello")
  {extra}
  (func (export "pm_abi_version") (result i32) (i32.const 103))
  (func (export "pm_alloc") (param $b i32) (result i32) (local $p i32)
    (local.set $p (global.get $heap))
    (global.set $heap (i32.add (global.get $heap) (local.get $b)))
    (local.get $p))
  (func (export "pm_prepare") (param $ptr i32) (param $n i32)
    {prepare})
  (func (export "pm_render") (param $ctx i32) (param $s i32) (param $n i32) (param $out i32) (local $i i32)
    {render})
)"#
    );
    wat::parse_str(src).expect("valid wat")
}

/// Default prepare: remember the first param.
const PREPARE_P0: &str = "(global.set $p0 (f32.load (local.get $ptr)))";

/// Render: out[i] = p0 + sample[i].x + calls (calls incremented per render).
const RENDER_ADD: &str = r#"
    (global.set $calls (f32.add (global.get $calls) (f32.const 1)))
    (block $done (loop $l
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      (f32.store
        (i32.add (local.get $out) (i32.mul (local.get $i) (i32.const 4)))
        (f32.add (f32.add (global.get $p0) (global.get $calls))
          (f32.load (i32.add (local.get $s) (i32.mul (local.get $i) (i32.const 80))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))"#;

/// Runtime with a recording event sink.
fn runtime(cfg: RuntimeConfig) -> (WasmtimeRuntime, Arc<Mutex<Vec<RuntimeEvent>>>) {
    let rt = WasmtimeRuntime::with_config(cfg).expect("runtime");
    let events: Arc<Mutex<Vec<RuntimeEvent>>> = Arc::default();
    let sink = events.clone();
    rt.set_event_sink(move |e| sink.lock().unwrap().push(e));
    (rt, events)
}

/// Loads `wasm` as the only plugin of the table.
fn with_plugin(rt: &WasmtimeRuntime, hash: &str, wasm: Vec<u8>) {
    rt.sync_plugins(&[PluginBlob { hash: hash.into(), wasm }]);
}

/// Scalar frame context (arity 1).
fn ctx() -> FrameCtx {
    let mut c = FrameCtx([0.0; CTX_FIELDS]);
    c.0[crate::runtime::ctx::ARITY] = 1.0;
    c
}

/// Samples with x = 0, 1, 2, …
fn samples(n: usize) -> Vec<Sample> {
    (0..n).map(|i| {
        let mut s = Sample::default();
        s.0[0] = i as f32;
        s
    }).collect()
}

/// Renders `n` samples of instance 1.
fn render(rt: &mut WasmtimeRuntime, n: usize) -> Result<Vec<f32>, RuntimeError> {
    let mut out = vec![0.0; n];
    rt.render(1, &ctx(), &samples(n), 1, &mut out).map(|_| out)
}

/// The single plugin error recorded so far.
fn only_error(events: &Arc<Mutex<Vec<RuntimeEvent>>>) -> (Option<u32>, String, TrapReason) {
    let ev = events.lock().unwrap();
    let errors: Vec<_> = ev
        .iter()
        .filter_map(|e| match e {
            RuntimeEvent::PluginError { instance, message, reason, .. } => Some((*instance, message.clone(), *reason)),
            _ => None,
        })
        .collect();
    assert_eq!(errors.len(), 1, "expected one error, got {errors:?}");
    errors[0].clone()
}

// ── Buffer protocol ──────────────────────────────

#[test]
fn prepares_and_renders_through_plugin_memory() {
    let (mut rt, events) = runtime(RuntimeConfig::default());
    with_plugin(&rt, "a", plugin(RENDER_ADD, PREPARE_P0, ""));
    rt.prepare(1, 0, &[0.5]).unwrap();
    assert_eq!(render(&mut rt, 3).unwrap(), vec![1.5, 2.5, 3.5]);
    // State persists between renders; regions grow for more samples.
    assert_eq!(render(&mut rt, 40).unwrap()[39], 41.5);
    assert_eq!(rt.instance_count(), 1);
    assert!(events.lock().unwrap().is_empty());
}

#[test]
fn zero_samples_do_not_call_the_plugin() {
    let (mut rt, _) = runtime(RuntimeConfig::default());
    with_plugin(&rt, "a", plugin("unreachable", PREPARE_P0, ""));
    rt.prepare(1, 0, &[]).unwrap();
    assert_eq!(render(&mut rt, 0), Ok(vec![]));
}

// ── Budget ───────────────────────────────────────

/// Render calling `pm.budget` `$k` times (k = first param).
fn budget_loop_plugin() -> Vec<u8> {
    plugin(
        r#"(local.set $i (i32.trunc_f32_u (global.get $p0)))
           (block $done (loop $l
             (br_if $done (i32.eqz (local.get $i)))
             (call $budget)
             (local.set $i (i32.sub (local.get $i) (i32.const 1)))
             (br $l)))"#,
        PREPARE_P0,
        "",
    )
}

#[test]
fn budget_is_base_plus_per_sample() {
    let (mut rt, events) = runtime(RuntimeConfig::default());
    with_plugin(&rt, "a", budget_loop_plugin());
    // 1 sample: 50 000 + 2 000 = 52 000 units.
    rt.prepare(1, 0, &[52_000.0]).unwrap();
    assert!(render(&mut rt, 1).is_ok());
    rt.prepare(1, 0, &[52_001.0]).unwrap();
    assert!(matches!(render(&mut rt, 1), Err(RuntimeError::Trap(_))));
    let (instance, message, reason) = only_error(&events);
    assert_eq!((instance, reason), (Some(1), TrapReason::Budget));
    assert!(message.contains("iteration budget exceeded"), "{message}");
    // The failed instance is dropped (the engine disables it).
    assert_eq!(rt.instance_count(), 0);
    assert_eq!(render(&mut rt, 1), Err(RuntimeError::NotLoaded));
}

#[test]
fn infinite_loop_hits_the_budget() {
    let (mut rt, events) = runtime(RuntimeConfig::default());
    with_plugin(&rt, "a", plugin("(loop $l (call $budget) (br $l))", PREPARE_P0, ""));
    rt.prepare(1, 0, &[]).unwrap();
    assert!(render(&mut rt, 4).is_err());
    assert_eq!(only_error(&events).2, TrapReason::Budget);
}

#[test]
fn prepare_budget_overrun_fails_prepare() {
    let (mut rt, events) = runtime(RuntimeConfig::default());
    with_plugin(&rt, "a", plugin("", "(loop $l (call $budget) (br $l))", ""));
    assert!(matches!(rt.prepare(1, 0, &[1.0]), Err(RuntimeError::Trap(_))));
    assert_eq!(only_error(&events).2, TrapReason::Budget);
    assert_eq!(rt.instance_count(), 0);
}

// ── Traps ────────────────────────────────────────

#[test]
fn wasm_trap_becomes_runtime_trap() {
    let (mut rt, events) = runtime(RuntimeConfig::default());
    with_plugin(&rt, "a", plugin("unreachable", PREPARE_P0, ""));
    rt.prepare(1, 0, &[]).unwrap();
    assert!(matches!(render(&mut rt, 1), Err(RuntimeError::Trap(m)) if m.starts_with("trap: ")));
    assert_eq!(only_error(&events).2, TrapReason::Trap);
}

#[test]
fn abort_reports_the_assemblyscript_message() {
    let (mut rt, events) = runtime(RuntimeConfig::default());
    with_plugin(&rt, "a", plugin("(call $abort (i32.const 32) (i32.const 0) (i32.const 7) (i32.const 3))", PREPARE_P0, ""));
    rt.prepare(1, 0, &[]).unwrap();
    assert!(render(&mut rt, 1).is_err());
    let (_, message, reason) = only_error(&events);
    assert_eq!(reason, TrapReason::Abort);
    assert_eq!(message, "abort: hello (:7:3)");
}

#[test]
fn runaway_code_without_instrumentation_is_interrupted() {
    let cfg = RuntimeConfig { call_timeout: Duration::from_millis(50), epoch_tick: Duration::from_millis(5), ..Default::default() };
    let (mut rt, events) = runtime(cfg);
    with_plugin(&rt, "a", plugin("(loop $l (br $l))", PREPARE_P0, ""));
    rt.prepare(1, 0, &[]).unwrap();
    let t = Instant::now();
    assert!(render(&mut rt, 1).is_err());
    assert!(t.elapsed() < Duration::from_secs(5), "guard took {:?}", t.elapsed());
    let (_, message, reason) = only_error(&events);
    assert_eq!(reason, TrapReason::Trap);
    assert!(message.contains("time limit"), "{message}");
}

// ── Memory ───────────────────────────────────────

#[test]
fn memory_is_capped_at_256_pages() {
    let (mut rt, _) = runtime(RuntimeConfig::default());
    // out[0] = grow(255) (1 → 256 pages: ok, returns 1), out[1] = grow(1) (refused: -1).
    let wasm = plugin(
        r#"(f32.store (local.get $out) (f32.convert_i32_s (memory.grow (i32.const 255))))
           (f32.store offset=4 (local.get $out) (f32.convert_i32_s (memory.grow (i32.const 1))))"#,
        PREPARE_P0,
        "",
    );
    with_plugin(&rt, "a", wasm);
    rt.prepare(1, 0, &[]).unwrap();
    assert_eq!(render(&mut rt, 2).unwrap(), vec![1.0, -1.0]);
}

#[test]
fn limiter_caps_memory_even_with_a_larger_declared_type() {
    let cfg = RuntimeConfig { max_pages: 4, ..Default::default() };
    let (mut rt, _) = runtime(cfg);
    let wasm = plugin("(f32.store (local.get $out) (f32.convert_i32_s (memory.grow (i32.const 4))))", PREPARE_P0, "");
    with_plugin(&rt, "a", wasm);
    rt.prepare(1, 0, &[]).unwrap();
    assert_eq!(render(&mut rt, 1).unwrap(), vec![-1.0]);
}

#[test]
fn module_needing_more_than_the_cap_fails_to_instantiate() {
    let (mut rt, events) = runtime(RuntimeConfig::default());
    let wasm = wat::parse_str(
        r#"(module (import "env" "memory" (memory 300))
             (func (export "pm_abi_version") (result i32) (i32.const 103))
             (func (export "pm_render") (param i32 i32 i32 i32)))"#,
    )
    .unwrap();
    with_plugin(&rt, "a", wasm);
    assert!(matches!(rt.prepare(1, 0, &[]), Err(RuntimeError::Trap(_))));
    assert_eq!(only_error(&events).2, TrapReason::Trap);
}

// ── Module checks ────────────────────────────────

#[test]
fn forbidden_imports_and_wrong_abi_are_rejected() {
    let (mut rt, events) = runtime(RuntimeConfig::default());
    let wasi = wat::parse_str(
        r#"(module (import "wasi_snapshot_preview1" "fd_write" (func (param i32 i32 i32 i32) (result i32)))
             (func (export "pm_abi_version") (result i32) (i32.const 103)))"#,
    )
    .unwrap();
    with_plugin(&rt, "wasi", wasi);
    assert!(rt.prepare(1, 0, &[]).is_err());
    assert!(only_error(&events).1.starts_with("forbidden imports: wasi_snapshot_preview1.fd_write"));

    events.lock().unwrap().clear();
    let v102 = wat::parse_str(
        r#"(module (import "env" "memory" (memory 1))
             (func (export "pm_abi_version") (result i32) (i32.const 102))
             (func (export "pm_render") (param i32 i32 i32 i32)))"#,
    )
    .unwrap();
    with_plugin(&rt, "v102", v102);
    assert!(rt.prepare(1, 0, &[]).is_err());
    assert!(only_error(&events).1.starts_with("plugin ABI 1.2 is not supported"));
}

// ── Logs ─────────────────────────────────────────

#[test]
fn logs_are_routed_and_rate_limited() {
    let (mut rt, events) = runtime(RuntimeConfig::default());
    let wasm = plugin(
        r#"(local.set $i (i32.const 25))
           (block $done (loop $l
             (br_if $done (i32.eqz (local.get $i)))
             (call $log (i32.const 64) (i32.const 5))
             (local.set $i (i32.sub (local.get $i) (i32.const 1)))
             (br $l)))"#,
        PREPARE_P0,
        "",
    );
    with_plugin(&rt, "a", wasm);
    rt.prepare(1, 0, &[]).unwrap();
    render(&mut rt, 1).unwrap();
    let ev = events.lock().unwrap();
    assert!(!ev.is_empty() && ev.len() <= LOG_RATE as usize * 2, "{} logs", ev.len());
    assert!(ev.iter().all(|e| *e == RuntimeEvent::PluginLog { hash: "a".into(), message: "hello".into() }));
}

// ── Lifecycle ────────────────────────────────────

#[test]
fn reprepare_keeps_state_and_replacement_starts_fresh() {
    let (mut rt, _) = runtime(RuntimeConfig::default());
    let a = plugin(RENDER_ADD, PREPARE_P0, "");
    // B: same as A but adds 100.
    let b = plugin(RENDER_ADD, "(global.set $p0 (f32.add (f32.const 100) (f32.load (local.get $ptr))))", "");
    with_plugin(&rt, "a", a);
    rt.prepare(1, 0, &[0.0]).unwrap();
    assert_eq!(render(&mut rt, 1).unwrap(), vec![1.0]);
    // Param change: same instance, render counter keeps going.
    rt.prepare(1, 0, &[0.0]).unwrap();
    assert_eq!(render(&mut rt, 1).unwrap(), vec![2.0]);
    // Plugin replacement (same key, new hash in the table): fresh instance.
    with_plugin(&rt, "b", b);
    rt.prepare(1, 0, &[0.0]).unwrap();
    assert_eq!(rt.instance_hash(1).as_deref(), Some("b"));
    assert_eq!(render(&mut rt, 1).unwrap(), vec![101.0]);
    // Both modules stay cached.
    assert_eq!(rt.module_count(), 2);
}

#[test]
fn release_frees_the_instance() {
    let (mut rt, _) = runtime(RuntimeConfig::default());
    with_plugin(&rt, "a", plugin(RENDER_ADD, PREPARE_P0, ""));
    rt.prepare(1, 0, &[0.0]).unwrap();
    rt.prepare(2, 0, &[0.0]).unwrap();
    rt.release(1);
    assert_eq!(rt.instance_count(), 1);
    assert_eq!(render(&mut rt, 1), Err(RuntimeError::NotLoaded));
}

#[test]
fn missing_suspended_and_unloaded_plugins_are_not_loaded() {
    let (mut rt, events) = runtime(RuntimeConfig::default());
    // Table entry without a module, and an index beyond the table.
    rt.set_table(&["missing"]);
    assert_eq!(rt.prepare(1, 0, &[]), Err(RuntimeError::NotLoaded));
    assert_eq!(rt.prepare(1, 5, &[]), Err(RuntimeError::NotLoaded));
    // Suspension drops live instances and blocks prepare.
    with_plugin(&rt, "a", plugin(RENDER_ADD, PREPARE_P0, ""));
    rt.prepare(1, 0, &[]).unwrap();
    rt.set_suspended(&["a"]);
    assert_eq!(rt.instance_count(), 0);
    assert_eq!(rt.prepare(1, 0, &[]), Err(RuntimeError::NotLoaded));
    rt.set_suspended::<&str>(&[]);
    rt.prepare(1, 0, &[]).unwrap();
    // Unload drops the module and its instances.
    rt.unload("a");
    assert_eq!((rt.instance_count(), rt.has("a")), (0, false));
    assert!(events.lock().unwrap().is_empty());
}

#[test]
fn compile_cache_is_keyed_by_hash() {
    let (rt, events) = runtime(RuntimeConfig::default());
    let blob = PluginBlob { hash: "a".into(), wasm: plugin(RENDER_ADD, PREPARE_P0, "") };
    assert_eq!(rt.sync_plugins(std::slice::from_ref(&blob)), 1);
    assert_eq!(rt.sync_plugins(std::slice::from_ref(&blob)), 0);
    assert_eq!(rt.module_count(), 1);
    // Garbage bytes: load error, reported without an instance.
    assert!(rt.load("bad", b"not wasm").is_err());
    assert_eq!(only_error(&events).0, None);
    assert!(!rt.has("bad"));
}

#[test]
fn compile_outside_the_lock_fills_the_same_cache() {
    let (rt, events) = runtime(RuntimeConfig::default());
    let wasm = plugin(RENDER_ADD, PREPARE_P0, "");
    // Compiled on another thread while the handle stays usable.
    let other = rt.clone();
    let w = wasm.clone();
    std::thread::spawn(move || other.compile("a", &w).unwrap()).join().unwrap();
    assert!(rt.has("a"));
    // A later sync finds it cached (nothing new compiled).
    assert_eq!(rt.sync_plugins(&[PluginBlob { hash: "a".into(), wasm }]), 0);
    assert!(rt.compile("bad", b"not wasm").is_err());
    assert_eq!(only_error(&events).0, None);
    assert!(!rt.has("bad"));
}

#[test]
fn handle_stays_usable_after_boxing_into_the_engine() {
    use crate::engine::EffectEngine;
    let (rt, _) = runtime(RuntimeConfig::default());
    with_plugin(&rt, "a", plugin("unreachable", PREPARE_P0, ""));
    let _engine = EffectEngine::with_runtime(Box::new(rt.clone()));
    // The runtime handle stays usable by the host after boxing.
    assert!(rt.has("a"));
}

// ── Chunked renders ──────────────────────────────

#[path = "chunk_tests.rs"]
mod chunks;
