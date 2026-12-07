// ── Parallel render tests ────────────────────────
//
// A frame rendered on 2..6 pool threads (`render_fill` with `parallel`)
// must give what the serial render gives: the same outputs, the same
// outcome (ok / the same failure reason and message), the same `pm.log`
// events, and the same instance state afterwards (dropped after a
// failure, prepared with the latest params otherwise). Small chunks and no
// parallel threshold make every case split into many chunks.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::*;
use crate::runtime::{ctx as cf, FrameCtx, ModifierRuntime, RuntimeError, Sample, CTX_FIELDS};

// ── Plugin ───────────────────────────────────────

/// Test plugin. Per sample `i` (x = sample.x):
///   - aborts when x == p0 (line = x, so the message names the sample),
///   - traps (`unreachable`) when x == p4,
///   - loops forever without budget calls when x == p6 (runaway guard),
///   - calls `pm.budget` trunc(x · p1) + trunc(p2) times,
///   - logs one letter of "hello" when p3 > 0 and x mod p3 == 0,
///   - writes out[i] = x · 0.5 + base0 + ctx.timePhase + p7.
/// Params p0, p4, p6 = −1 disable their case.
fn test_plugin() -> Vec<u8> {
    let src = r#"(module
  (import "env" "memory" (memory 1))
  (import "env" "abort" (func $abort (param i32 i32 i32 i32)))
  (import "pm" "budget" (func $budget))
  (import "pm" "log" (func $log (param i32 i32)))
  (global $heap (mut i32) (i32.const 1024))
  (global $p0 (mut f32) (f32.const -1))
  (global $p1 (mut f32) (f32.const 0))
  (global $p2 (mut f32) (f32.const 0))
  (global $p3 (mut f32) (f32.const 0))
  (global $p4 (mut f32) (f32.const -1))
  (global $p6 (mut f32) (f32.const -1))
  (global $p7 (mut f32) (f32.const 0))
  (data (i32.const 28) "\0a\00\00\00h\00e\00l\00l\00o\00")
  (data (i32.const 64) "hello")
  (func (export "pm_abi_version") (result i32) (i32.const 103))
  (func (export "pm_alloc") (param $b i32) (result i32) (local $p i32) (local $end i32)
    (local.set $p (global.get $heap))
    (local.set $end (i32.add (local.get $p) (local.get $b)))
    (if (i32.gt_u (local.get $end) (i32.mul (memory.size) (i32.const 65536)))
      (then (drop (memory.grow (i32.sub
        (i32.div_u (i32.add (local.get $end) (i32.const 65535)) (i32.const 65536))
        (memory.size))))))
    (global.set $heap (local.get $end))
    (local.get $p))
  (func $param (param $ptr i32) (param $n i32) (param $k i32) (param $default f32) (result f32)
    (if (result f32) (i32.gt_s (local.get $n) (local.get $k))
      (then (f32.load (i32.add (local.get $ptr) (i32.mul (local.get $k) (i32.const 4)))))
      (else (local.get $default))))
  (func (export "pm_prepare") (param $ptr i32) (param $n i32)
    (global.set $p0 (call $param (local.get $ptr) (local.get $n) (i32.const 0) (f32.const -1)))
    (global.set $p1 (call $param (local.get $ptr) (local.get $n) (i32.const 1) (f32.const 0)))
    (global.set $p2 (call $param (local.get $ptr) (local.get $n) (i32.const 2) (f32.const 0)))
    (global.set $p3 (call $param (local.get $ptr) (local.get $n) (i32.const 3) (f32.const 0)))
    (global.set $p4 (call $param (local.get $ptr) (local.get $n) (i32.const 4) (f32.const -1)))
    (global.set $p6 (call $param (local.get $ptr) (local.get $n) (i32.const 6) (f32.const -1)))
    (global.set $p7 (call $param (local.get $ptr) (local.get $n) (i32.const 7) (f32.const 0))))
  (func (export "pm_render") (param $ctx i32) (param $s i32) (param $n i32) (param $out i32)
    (local $i i32) (local $sp i32) (local $x f32) (local $k i32)
    (block $done (loop $samples
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      (local.set $sp (i32.add (local.get $s) (i32.mul (local.get $i) (i32.const 80))))
      (local.set $x (f32.load (local.get $sp)))
      (if (f32.eq (local.get $x) (global.get $p0))
        (then (call $abort (i32.const 32) (i32.const 32) (i32.trunc_f32_s (local.get $x)) (i32.const 0))))
      (if (f32.eq (local.get $x) (global.get $p4)) (then unreachable))
      (if (f32.eq (local.get $x) (global.get $p6)) (then (loop $forever (br $forever))))
      (local.set $k (i32.add
        (i32.trunc_f32_s (f32.mul (local.get $x) (global.get $p1)))
        (i32.trunc_f32_s (global.get $p2))))
      (block $bd (loop $bl
        (br_if $bd (i32.le_s (local.get $k) (i32.const 0)))
        (call $budget)
        (local.set $k (i32.sub (local.get $k) (i32.const 1)))
        (br $bl)))
      (if (f32.gt (global.get $p3) (f32.const 0))
        (then (if (i32.eqz (i32.rem_s (i32.trunc_f32_s (local.get $x)) (i32.trunc_f32_s (global.get $p3))))
          (then (call $log
            (i32.add (i32.const 64) (i32.rem_s (i32.trunc_f32_s (local.get $x)) (i32.const 5)))
            (i32.const 1))))))
      (f32.store
        (i32.add (local.get $out) (i32.mul (local.get $i) (i32.const 4)))
        (f32.add
          (f32.add (f32.mul (local.get $x) (f32.const 0.5)) (f32.load offset=32 (local.get $sp)))
          (f32.add (f32.load offset=32 (local.get $ctx)) (global.get $p7))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $samples)))))
"#;
    wat::parse_str(src).expect("valid wat")
}

/// Params: abort at, budget slope, budget per sample, log every, trap at,
/// (unused), runaway at, output offset.
fn params(abort_at: f32, slope: f32, per_sample: f32, log_every: f32, trap_at: f32, runaway_at: f32, offset: f32) -> Vec<f32> {
    vec![abort_at, slope, per_sample, log_every, trap_at, 0.0, runaway_at, offset]
}

/// Plain params: no failure, one budget unit per sample, no logs.
fn plain(offset: f32) -> Vec<f32> {
    params(-1.0, 0.0, 1.0, 0.0, -1.0, -1.0, offset)
}

// ── Harness ──────────────────────────────────────

/// Samples per frame (with `CHUNK` = 16 chunks).
const COUNT: usize = 1000;
/// Max samples per `pm_render` call.
const CHUNK: usize = 64;

/// Config with small chunks, no parallel threshold and `budget_base` /
/// `budget_per_sample` as given.
fn config(base: i64, per_sample: i64) -> RuntimeConfig {
    RuntimeConfig {
        budget_base: base,
        budget_per_sample: per_sample,
        chunk_samples: CHUNK,
        parallel_min_samples: 1,
        parallel_min_chunk: 1,
        call_timeout: Duration::from_millis(100),
        ..RuntimeConfig::default()
    }
}

/// Samples x = 0..count, base0 = x / count.
fn samples(count: usize) -> Vec<Sample> {
    (0..count)
        .map(|i| {
            let mut s = Sample::default();
            s.0[0] = i as f32;
            s.0[crate::runtime::sample::BASE0] = i as f32 / count as f32;
            s
        })
        .collect()
}

/// Scalar ctx at time phase `t`.
fn ctx(t: f32) -> FrameCtx {
    let mut c = FrameCtx([0.0; CTX_FIELDS]);
    c.0[cf::ARITY] = 1.0;
    c.0[cf::TIME_PHASE] = t;
    c
}

/// What one frame did: outcome, output bits, events so far.
type Frame = (Result<(), RuntimeError>, Vec<u32>, Vec<RuntimeEvent>);

/// A runtime with the test plugin as plugin 0 and an event recorder.
fn runtime(cfg: RuntimeConfig) -> (WasmtimeRuntime, Arc<Mutex<Vec<RuntimeEvent>>>) {
    let rt = WasmtimeRuntime::with_config(cfg).expect("runtime");
    let events: Arc<Mutex<Vec<RuntimeEvent>>> = Arc::default();
    let sink = events.clone();
    rt.set_event_sink(move |e| sink.lock().unwrap().push(e));
    rt.sync_plugins(&[PluginBlob { hash: "t".into(), wasm: test_plugin() }]);
    (rt, events)
}

/// Runs `steps` (prepare params / render at a time phase) on a fresh
/// runtime, in a pool of `threads` threads with `parallel` set, and returns
/// every render's frame.
fn run(cfg: &RuntimeConfig, threads: usize, parallel: bool, steps: &[Step]) -> Vec<Frame> {
    let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build().expect("pool");
    pool.install(|| {
        let (mut rt, events) = runtime(cfg.clone());
        let samples = samples(COUNT);
        let mut frames = Vec::new();
        for step in steps {
            match step {
                Step::Prepare(p) => {
                    let _ = rt.prepare(1, 0, p);
                }
                Step::Render(t) => {
                    let mut out = vec![0.0f32; COUNT];
                    let r = rt.render_fill(1, &ctx(*t), &samples.as_slice(), 1, &mut out, parallel).expect("render_fill");
                    frames.push((r, out.iter().map(|v| v.to_bits()).collect(), events.lock().unwrap().clone()));
                }
            }
        }
        frames
    })
}

/// A step of a scenario.
enum Step {
    Prepare(Vec<f32>),
    Render(f32),
}

/// Asserts that every pool size gives the serial frames.
fn assert_parallel_equals_serial(name: &str, cfg: &RuntimeConfig, steps: &[Step]) -> Vec<Frame> {
    let serial = run(cfg, 1, false, steps);
    for threads in 2..=6 {
        let parallel = run(cfg, threads, true, steps);
        assert_eq!(parallel.len(), serial.len());
        for (k, (p, s)) in parallel.iter().zip(&serial).enumerate() {
            assert_eq!(p.0, s.0, "{name}: outcome of frame {k} with {threads} threads");
            // Outputs only count when the frame succeeded (the engine does not blend a failed one).
            if s.0.is_ok() {
                assert!(p.1 == s.1, "{name}: outputs of frame {k} with {threads} threads");
            }
            assert_eq!(p.2, s.2, "{name}: events after frame {k} with {threads} threads");
        }
    }
    serial
}

/// Plugin errors among `events`.
fn errors(events: &[RuntimeEvent]) -> Vec<(TrapReason, String)> {
    events
        .iter()
        .filter_map(|e| match e {
            RuntimeEvent::PluginError { reason, message, .. } => Some((*reason, message.clone())),
            _ => None,
        })
        .collect()
}

// ── Tests ────────────────────────────────────────

#[test]
fn outputs_equal_the_serial_render_for_any_pool_size() {
    let cfg = config(50_000, 2_000);
    let frames = assert_parallel_equals_serial(
        "plain",
        &cfg,
        &[Step::Prepare(plain(0.25)), Step::Render(0.0), Step::Render(1.5), Step::Prepare(plain(-3.0)), Step::Render(2.0)],
    );
    assert!(frames.iter().all(|f| f.0.is_ok()));
    // Re-prepared helpers render with the new params.
    assert_eq!(f32::from_bits(frames[2].1[10]), 10.0 * 0.5 + 0.01 + 2.0 - 3.0);
}

#[test]
fn small_frames_and_single_threads_stay_serial_and_equal() {
    // Below the threshold the parallel flag changes nothing.
    let cfg = RuntimeConfig { parallel_min_samples: COUNT + 1, ..config(50_000, 2_000) };
    assert_parallel_equals_serial("threshold", &cfg, &[Step::Prepare(plain(1.0)), Step::Render(0.5)]);
}

#[test]
fn the_first_failing_sample_decides_like_serial() {
    let cfg = config(50_000, 2_000);
    // Abort at 300, trap at 700: serial stops at 300 (abort).
    let a = assert_parallel_equals_serial("abort first", &cfg, &[Step::Prepare(params(300.0, 0.0, 1.0, 0.0, 700.0, -1.0, 0.0)), Step::Render(0.0), Step::Render(0.1)]);
    assert_eq!(errors(&a[0].2), vec![(TrapReason::Abort, "abort: hello (hello:300:0)".to_string())]);
    // The instance is gone after the failure (next frame: not loaded).
    assert_eq!(a[1].0, Err(RuntimeError::NotLoaded));
    // Trap at 300, abort at 700: the trap.
    let b = assert_parallel_equals_serial("trap first", &cfg, &[Step::Prepare(params(700.0, 0.0, 1.0, 0.0, 300.0, -1.0, 0.0)), Step::Render(0.0)]);
    assert_eq!(errors(&b[0].2).len(), 1);
    assert_eq!(errors(&b[0].2)[0].0, TrapReason::Trap);
    // A failure in the last chunk.
    assert_parallel_equals_serial("abort last", &cfg, &[Step::Prepare(params(999.0, 0.0, 1.0, 0.0, -1.0, -1.0, 0.0)), Step::Render(0.0)]);
}

#[test]
fn a_budget_overrun_matches_serial_with_its_logs() {
    // 4 units per sample; the slope makes later samples need more, so the
    // frame's budget runs out at x = 657; logs every 113th sample
    // (only those before the overrun are emitted).
    let cfg = config(0, 4);
    let f = assert_parallel_equals_serial("overrun", &cfg, &[Step::Prepare(params(-1.0, 0.02, 0.0, 113.0, -1.0, -1.0, 0.0)), Step::Render(0.0)]);
    assert_eq!(errors(&f[0].2), vec![(TrapReason::Budget, "iteration budget exceeded (infinite loop?)".to_string())]);
    let logs = f[0].2.iter().filter(|e| matches!(e, RuntimeEvent::PluginLog { .. })).count();
    assert_eq!(logs, 6, "logs of x = 0, 113, …, 565");
    // An abort behind the overrun point is never reached; one before it is.
    let late = assert_parallel_equals_serial("abort after overrun", &cfg, &[Step::Prepare(params(900.0, 0.02, 0.0, 0.0, -1.0, -1.0, 0.0)), Step::Render(0.0)]);
    assert_eq!(errors(&late[0].2)[0].0, TrapReason::Budget);
    let early = assert_parallel_equals_serial("abort before overrun", &cfg, &[Step::Prepare(params(200.0, 0.02, 0.0, 0.0, -1.0, -1.0, 0.0)), Step::Render(0.0)]);
    assert_eq!(errors(&early[0].2)[0].0, TrapReason::Abort);
}

#[test]
fn a_frame_using_exactly_its_budget_succeeds_like_serial() {
    // 4 units per sample, budget 4 × count: every unit is needed, so other
    // members' unused batches make a member run dry (completed serially).
    let exact = assert_parallel_equals_serial("exact budget", &config(0, 4), &[Step::Prepare(params(-1.0, 0.0, 4.0, 0.0, -1.0, -1.0, 0.0)), Step::Render(0.0), Step::Render(0.5)]);
    assert!(exact.iter().all(|f| f.0.is_ok()));
    // One unit less: the very last call fails.
    let short = assert_parallel_equals_serial("one short", &config(-1, 4), &[Step::Prepare(params(-1.0, 0.0, 4.0, 0.0, -1.0, -1.0, 0.0)), Step::Render(0.0)]);
    assert_eq!(errors(&short[0].2)[0].0, TrapReason::Budget);
}

#[test]
fn logs_keep_the_serial_order() {
    // Logs at x = 0, 113, …, 904 (9 letters, below the rate limit).
    let f = assert_parallel_equals_serial("logs", &config(50_000, 2_000), &[Step::Prepare(params(-1.0, 0.0, 1.0, 113.0, -1.0, -1.0, 0.0)), Step::Render(0.0)]);
    let letters: String = f[0]
        .2
        .iter()
        .filter_map(|e| match e {
            RuntimeEvent::PluginLog { message, .. } => Some(message.clone()),
            _ => None,
        })
        .collect();
    let expected: String = (0..COUNT).step_by(113).map(|x| "hello".as_bytes()[x % 5] as char).collect();
    assert_eq!(letters, expected);
}

#[test]
fn a_runaway_chunk_is_interrupted_like_serial() {
    let f = assert_parallel_equals_serial("runaway", &config(50_000, 2_000), &[Step::Prepare(params(-1.0, 0.0, 1.0, 0.0, -1.0, 500.0, 0.0)), Step::Render(0.0)]);
    let e = errors(&f[0].2);
    assert_eq!(e.len(), 1);
    assert!(e[0].1.contains("runaway"), "{e:?}");
}

#[test]
fn helpers_are_bounded_and_dropped_with_the_instance() {
    let pool = rayon::ThreadPoolBuilder::new().num_threads(4).build().unwrap();
    pool.install(|| {
        let (mut rt, _) = runtime(config(50_000, 2_000));
        rt.prepare(1, 0, &plain(0.0)).unwrap();
        let s = samples(COUNT);
        let mut out = vec![0.0; COUNT];
        rt.render_fill(1, &ctx(0.0), &s.as_slice(), 1, &mut out, true).unwrap().unwrap();
        let helpers = |rt: &WasmtimeRuntime| rt.lock().instances.get(&1).map(|b| b.helpers.iter().filter(|h| h.is_some()).count());
        assert_eq!(helpers(&rt), Some(3), "pool threads − 1 helpers");
        rt.release(1);
        assert_eq!(helpers(&rt), None);
    });
}

#[test]
fn frames_really_split_and_a_dry_pool_still_succeeds() {
    let pool = rayon::ThreadPoolBuilder::new().num_threads(4).build().unwrap();
    pool.install(|| {
        let stats = |rt: &WasmtimeRuntime| rt.lock().instances.get(&1).map(|b| b.stats);
        let s = samples(COUNT);
        let mut out = vec![0.0; COUNT];
        // Plenty of budget: parallel, no serial completion.
        let (mut rt, _) = runtime(config(50_000, 2_000));
        rt.prepare(1, 0, &plain(0.0)).unwrap();
        rt.render_fill(1, &ctx(0.0), &s.as_slice(), 1, &mut out, true).unwrap().unwrap();
        assert_eq!(stats(&rt), Some((1, 0)));
        // Exactly the budget: the first member takes it all (one batch), so
        // every other member that starts a chunk runs dry and the frame is
        // completed serially (when no other member got to a chunk, the first
        // one rendered them all: also correct, see `records_resolve_to_…`).
        let (mut rt, _) = runtime(config(0, 4));
        rt.prepare(1, 0, &params(-1.0, 0.0, 4.0, 0.0, -1.0, -1.0, 0.0)).unwrap();
        for _ in 0..20 {
            rt.render_fill(1, &ctx(0.0), &s.as_slice(), 1, &mut out, true).unwrap().unwrap();
        }
        let (frames, resumes) = stats(&rt).unwrap();
        assert_eq!(frames, 20);
        assert!(resumes <= 20);
    });
}
