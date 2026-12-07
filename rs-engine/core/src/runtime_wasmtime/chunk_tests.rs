// ── Chunked render tests ─────────────────────────
//
// A frame with more samples than `RuntimeConfig::chunk_samples` renders in
// consecutive `pm_render` calls: any sample count fits the memory cap, the
// output equals one call over all samples, the budget stays one per frame
// and the runaway deadline one per call. The six built-ins render
// 1,000,000 samples.

use super::*;
use crate::runtime::{ctx as cf, sample as sf};
use serde_json::Value;

// ── Helpers ──────────────────────────────────────

/// A pure plugin (out[i] = p0 + sample[i].x, `k` = p0 `pm.budget` calls per
/// sample when `budget` is set) whose `pm_alloc` grows memory as needed.
fn pure_plugin(budget: bool) -> Vec<u8> {
    let per_sample = if budget {
        r#"(local.set $k (i32.trunc_f32_u (global.get $p0)))
           (block $bd (loop $bl
             (br_if $bd (i32.eqz (local.get $k)))
             (call $budget)
             (local.set $k (i32.sub (local.get $k) (i32.const 1)))
             (br $bl)))"#
    } else {
        ""
    };
    let src = format!(
        r#"(module
  (import "env" "memory" (memory 1))
  (import "env" "abort" (func $abort (param i32 i32 i32 i32)))
  (import "pm" "budget" (func $budget))
  (import "pm" "log" (func $log (param i32 i32)))
  (global $heap (mut i32) (i32.const 1024))
  (global $p0 (mut f32) (f32.const 0))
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
  (func (export "pm_prepare") (param $ptr i32) (param $n i32)
    (global.set $p0 (f32.load (local.get $ptr))))
  (func (export "pm_render") (param $ctx i32) (param $s i32) (param $n i32) (param $out i32) (local $i i32) (local $k i32)
    (block $done (loop $l
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      {per_sample}
      (f32.store
        (i32.add (local.get $out) (i32.mul (local.get $i) (i32.const 4)))
        (f32.add (global.get $p0)
          (f32.load (i32.add (local.get $s) (i32.mul (local.get $i) (i32.const 80))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l))))
)"#
    );
    wat::parse_str(src).expect("valid wat")
}

/// Renders `n` samples (x = 0, 1, 2, …) of instance 1 with `cfg`.
fn pure_render(cfg: RuntimeConfig, p0: f32, n: usize, budget: bool) -> (Result<Vec<f32>, RuntimeError>, Arc<Mutex<Vec<RuntimeEvent>>>) {
    let (mut rt, events) = runtime(cfg);
    with_plugin(&rt, "pure", pure_plugin(budget));
    rt.prepare(1, 0, &[p0]).unwrap();
    (render(&mut rt, n), events)
}

// ── Pure plugin ──────────────────────────────────

#[test]
fn a_million_samples_fit_the_memory_cap() {
    let (out, events) = pure_render(RuntimeConfig::default(), 0.5, 1_000_000, false);
    let out = out.expect("1M samples render");
    assert!(events.lock().unwrap().is_empty());
    for i in [0usize, 16_383, 16_384, 500_000, 999_999] {
        assert_eq!(out[i], 0.5 + i as f32, "sample {i}");
    }
}

#[test]
fn chunked_output_equals_one_call() {
    // One call: chunk ≥ count (40k samples = 3.2 MB, within the cap).
    let one = RuntimeConfig { chunk_samples: 1 << 20, ..Default::default() };
    let (whole, _) = pure_render(one, 0.25, 40_000, false);
    for chunk in [1, 7, 4_099, RENDER_CHUNK_SAMPLES] {
        let (chunked, _) = pure_render(RuntimeConfig { chunk_samples: chunk, ..Default::default() }, 0.25, 40_000, false);
        assert_eq!(chunked, whole, "chunk {chunk}");
    }
}

#[test]
fn budget_is_one_per_frame_across_chunks() {
    // 100 samples, chunks of 10: frame budget 50 000 + 2 000 × 100 = 250 000.
    let cfg = || RuntimeConfig { chunk_samples: 10, ..Default::default() };
    // 2 500 calls per sample = exactly the frame budget.
    assert!(pure_render(cfg(), 2_500.0, 100, true).0.is_ok());
    // One more per sample exceeds the frame total although every chunk
    // alone (25 010) stays below it: the chunks share one budget.
    let (r, events) = pure_render(cfg(), 2_501.0, 100, true);
    assert!(matches!(r, Err(RuntimeError::Trap(_))));
    assert_eq!(only_error(&events).2, TrapReason::Budget);
}

#[test]
fn runaway_code_in_a_later_chunk_is_interrupted() {
    // Loops forever (uninstrumented) when the chunk's first sample has x ≥ 5:
    // chunks of one sample, so calls 1–5 return and call 6 never would.
    let spin = r#"(if (f32.ge (f32.load (local.get $s)) (f32.const 5))
          (then (loop $l (br $l))))"#;
    let cfg = RuntimeConfig { chunk_samples: 1, call_timeout: Duration::from_millis(50), epoch_tick: Duration::from_millis(5), ..Default::default() };
    let (mut rt, events) = runtime(cfg);
    with_plugin(&rt, "a", plugin(spin, PREPARE_P0, ""));
    rt.prepare(1, 0, &[]).unwrap();
    assert!(render(&mut rt, 5).is_ok());
    let t = Instant::now();
    assert!(render(&mut rt, 10).is_err());
    assert!(t.elapsed() < Duration::from_secs(5), "guard took {:?}", t.elapsed());
    assert!(only_error(&events).1.contains("time limit"));
}

// ── Built-in plugins ─────────────────────────────

/// The golden fixture dir (built-in wasm copies and their default params).
fn golden_dir() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/golden")
}

/// Deterministic samples spread over the room: position, room coordinates,
/// rank / group fields and bases vary per sample.
fn spread_samples(n: usize) -> Vec<Sample> {
    (0..n)
        .map(|i| {
            let mut s = Sample::default();
            let (col, row) = ((i % 1000) as f32, (i / 1000) as f32);
            s.0[sf::X] = col / 1000.0;
            s.0[sf::Y] = row / 1000.0;
            s.0[sf::U] = col / 999.0;
            s.0[sf::V] = row / 999.0;
            s.0[sf::GROUP_INDEX] = (i / 170) as f32;
            s.0[sf::GROUP_COUNT] = n.div_ceil(170) as f32;
            s.0[sf::HEAD_INDEX] = (i % 170) as f32;
            s.0[sf::HEAD_COUNT] = 170.0;
            s.0[sf::SEED] = ((i as u32).wrapping_mul(2_654_435_761) & 0xff_ffff) as f32;
            s.0[sf::SPATIAL] = col / 1000.0;
            s.0[sf::RANK] = (i % 64) as f32;
            s.0[sf::DIST_GROUP] = -1.0;
            for c in 0..3 {
                s.0[sf::BASE0 + c] = ((i * 7 + c * 13) % 256) as f32 / 255.0;
            }
            s
        })
        .collect()
}

/// Every built-in renders 1M samples (one frame) with its default params,
/// identically for two chunk sizes (compared over the first 100k samples). Before chunking, every one of them
/// trapped at the 16 MiB memory cap from ~200k samples on.
#[test]
fn every_builtin_renders_a_million_samples() {
    let params: Value = serde_json::from_str(&std::fs::read_to_string(golden_dir().join("plugin-params.json")).unwrap()).unwrap();
    let samples = spread_samples(1_000_000);
    for p in params["plugins"].as_array().unwrap() {
        let hash = p["hash"].as_str().unwrap();
        let wasm = std::fs::read(golden_dir().join("plugins").join(format!("{}.wasm", hash.trim_start_matches("sha256:")))).unwrap();
        let values: Vec<f32> = p["params"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap() as f32).collect();
        let arity = match p["signature"].as_str().unwrap() {
            "rgb" => 3,
            "panTilt" => 2,
            _ => 1,
        };
        let mut ctx = FrameCtx::default();
        ctx.0[cf::ARITY] = arity as f32;
        ctx.0[cf::TIME_MS] = 1234.0;
        ctx.0[cf::BEAT_TIME] = 2.5;
        ctx.0[cf::BPM] = 120.0;
        ctx.0[cf::PHASE_SPEED] = 0.5;
        ctx.0[cf::TIME_PHASE] = 1.25;
        ctx.0[cf::RANK_COUNT] = 64.0;
        ctx.0[cf::SPREAD] = 1.0;
        ctx.0[cf::HANDLE_END_X] = 1.0;
        ctx.0[cf::WORLD_ASPECT] = 1.0;
        ctx.0[cf::WORLD_DEPTH] = 1.0;
        ctx.0[cf::METERS_PER_UNIT] = 12.0;
        let run = |chunk: usize, samples: &[Sample]| {
            let (mut rt, events) = runtime(RuntimeConfig { chunk_samples: chunk, ..Default::default() });
            with_plugin(&rt, hash, wasm.clone());
            rt.prepare(1, 0, &values).unwrap();
            let mut out = vec![f32::NAN; samples.len() * arity];
            let r = rt.render(1, &ctx, samples, arity, &mut out);
            assert_eq!(r, Ok(()), "{hash}: {:?}", events.lock().unwrap());
            out
        };
        let a = run(RENDER_CHUNK_SAMPLES, &samples);
        // Other chunk boundaries over the first 100k samples (debug builds copy slowly).
        let b = run(4_099, &samples[..100_003]);
        assert!(a.iter().all(|v| v.is_finite()), "{hash}: non-finite output");
        assert!(a.iter().zip(&b).all(|(x, y)| x.to_bits() == y.to_bits()), "{hash}: output depends on the chunk size");
    }
}
