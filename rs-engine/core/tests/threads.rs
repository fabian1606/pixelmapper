// ── Thread-count independence ────────────────────
//
// The render loops run in chunks on the native thread pool (`par.rs`). The
// output must not depend on that: every scenario here renders the same
// frames on an engine with `set_parallel(true)` and one with
// `set_parallel(false)` (the single-thread path of the wasm32 build) and
// compares `dmx_buffer`, `render_buffer` and `base_buffer` bit for bit.
// Sizes are large enough that every stage really splits into chunks.
// Equality with the engine before the million-channels work at scale is
// checked by `examples/render_bench_digest.rs` (run it on both checkouts).
//
// With `native-runtime`, real plugins through `WasmtimeRuntime` too: the
// parallel engine spreads one modifier instance's frame over the pool
// (runtime_wasmtime/parallel.rs); for every built-in and the probe plugin,
// and for plugins that abort or overrun their budget mid-frame, the
// buffers, disabled flags and plugin errors must equal the serial engine's
// for every pool size.

#[path = "support/scale.rs"]
mod scale;
#[path = "support/stacks.rs"]
mod stacks;
#[cfg(feature = "native-runtime")]
#[path = "support/plugins.rs"]
mod plugins;

use rs_engine_core::engine::EffectEngine;
use rs_engine_core::signatures::Signature;
use rs_engine_core::texture::TextureKind;
use scale::{NativeStandIn, Variant};

/// Channels of the strip scenarios.
const CHANNELS: usize = 120_000;

/// Render times (ms) of every scenario.
fn times() -> Vec<f32> {
    (0..8).map(|k| 700.0 + k as f32 * 211.0).collect()
}

/// Renders `times` on both engines and asserts identical buffers.
fn assert_same(name: &str, parallel: &mut EffectEngine, serial: &mut EffectEngine) {
    parallel.set_parallel(true);
    serial.set_parallel(false);
    for t in times() {
        parallel.render(t, 16.0);
        serial.render(t, 16.0);
        assert_eq!(parallel.dmx_buffer, serial.dmx_buffer, "{name}: dmx at t = {t}");
        let bits = |b: &[f32]| b.iter().map(|v| v.to_bits()).collect::<Vec<u32>>();
        assert_eq!(bits(&parallel.render_buffer), bits(&serial.render_buffer), "{name}: render buffer at t = {t}");
        assert_eq!(bits(&parallel.base_buffer), bits(&serial.base_buffer), "{name}: base buffer at t = {t}");
        assert!(parallel.instances.iter().all(|i| !i.disabled), "{name}: an instance was disabled");
    }
}

/// Builds the same scenario twice.
fn pair(build: impl Fn() -> EffectEngine) -> (EffectEngine, EffectEngine) {
    (build(), build())
}

#[test]
fn strips_with_mixed_stack() {
    let strips = scale::strip_count(CHANNELS);
    let (mut a, mut b) = pair(|| {
        let mut e = scale::build(CHANNELS, Variant::OwnPlaying, true, Box::new(NativeStandIn)).engine;
        e.sync_effects(stacks::mixed_effects(strips));
        e.sync_modifiers(stacks::mixed_modifiers(strips));
        e.set_intensity((0..CHANNELS).step_by(3).map(|i| (scale::dmx_index(i), 0.25 + (i % 4) as f32 * 0.2)).collect());
        e
    });
    assert_same("mixed", &mut a, &mut b);
}

#[test]
fn strips_with_heavy_effects_and_modifiers() {
    let (mut a, mut b) = pair(|| {
        let mut e = scale::build(CHANNELS, Variant::SharedPlaying, false, Box::new(NativeStandIn)).engine;
        let mut effects = scale::effects_heavy();
        effects.push(scale::effect(9, vec![], vec![scale::texture(TextureKind::Strobe, 99)]));
        e.sync_effects(effects);
        e.sync_modifiers((1..=3).map(|k| scale::modifier(k, if k == 2 { Signature::Rgb } else { Signature::Scalar })).collect());
        e
    });
    assert_same("heavy", &mut a, &mut b);
}

#[test]
fn shared_slots_fall_back_to_serial_order() {
    // Every 97th channel lands on the slot of its predecessor: neither the
    // chaser / output stage nor the effects may write in parallel there.
    let (mut a, mut b) = pair(|| {
        let mut e = EffectEngine::with_runtime(Box::new(NativeStandIn));
        e.reset_clock(scale::BPM);
        let mut layout = scale::layout(CHANNELS, true);
        let mut k = 0usize;
        for f in &mut layout {
            for i in 1..f.channels.len() {
                k += 1;
                if k % 97 == 0 {
                    f.channels[i].dmx_index = f.channels[i - 1].dmx_index;
                }
            }
        }
        e.sync_layout(layout);
        e.sync_channels(scale::channel_entries(CHANNELS, Variant::OwnPlaying));
        e.sync_effects(vec![scale::effect(1, vec![scale::travel_segment()], vec![scale::texture(TextureKind::Noise, 3)])]);
        e.sync_modifiers(vec![scale::modifier(1, Signature::Scalar), scale::modifier(2, Signature::Rgb)]);
        e.set_intensity((0..CHANNELS).map(|i| (scale::dmx_index(i % 5000), 0.9)).collect());
        e
    });
    assert_same("shared slots", &mut a, &mut b);
}

#[test]
fn sixteen_bit_pan_tilt_and_rgbw() {
    let fixtures = 12_000;
    let (mut a, mut b) = pair(|| {
        stacks::wide_engine(fixtures, Box::new(NativeStandIn))
    });
    assert_same("16-bit", &mut a, &mut b);
}

// ── Real plugins (wasmtime) ──────────────────────

#[cfg(feature = "native-runtime")]
mod real_plugins {
    use super::*;
    use rs_engine_core::engine::ModifierInstance;
    use rs_engine_core::runtime_wasmtime::{PluginBlob, RuntimeConfig, RuntimeEvent};

    /// Pool sizes the parallel engine runs on.
    const POOLS: [usize; 5] = [1, 2, 3, 4, 6];

    /// What a run produced: buffers (bits) per frame, disabled flags, plugin errors.
    #[derive(Debug, PartialEq)]
    struct Run {
        frames: Vec<(Vec<u8>, Vec<u32>)>,
        disabled: Vec<bool>,
        errors: Vec<RuntimeEvent>,
    }

    /// Renders `times` on an engine of `channels` own playing channels with
    /// `mods` over the plugin table `blobs` (runtime `config`), in a pool of
    /// `threads` threads.
    fn run(channels: usize, config: &RuntimeConfig, blobs: &[PluginBlob], mods: &[ModifierInstance], parallel: bool, threads: usize) -> Run {
        let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build().expect("pool");
        pool.install(|| {
            let (runtime, events) = plugins::runtime_with(config.clone(), blobs);
            let mut e = scale::build(channels, Variant::OwnPlaying, false, Box::new(runtime)).engine;
            e.set_parallel(parallel);
            e.sync_modifiers(mods.to_vec());
            let bits = |b: &[f32]| b.iter().map(|v| v.to_bits()).collect::<Vec<u32>>();
            let frames = times()
                .into_iter()
                .map(|t| {
                    e.render(t, 16.0);
                    (e.dmx_buffer.clone(), bits(&e.render_buffer))
                })
                .collect();
            let errors = events.lock().unwrap().iter().filter(|ev| matches!(ev, RuntimeEvent::PluginError { .. })).cloned().collect();
            Run { frames, disabled: e.instances.iter().map(|i| i.disabled).collect(), errors }
        })
    }

    /// Asserts that every pool size gives the serial engine's run; returns it.
    fn assert_pool_independent(name: &str, channels: usize, config: &RuntimeConfig, blobs: &[PluginBlob], mods: &[ModifierInstance]) -> Run {
        let serial = run(channels, config, blobs, mods, false, 1);
        for threads in POOLS {
            let parallel = run(channels, config, blobs, mods, true, threads);
            assert_eq!(parallel.disabled, serial.disabled, "{name}: disabled flags with {threads} threads");
            assert_eq!(parallel.errors, serial.errors, "{name}: plugin errors with {threads} threads");
            for (k, (p, s)) in parallel.frames.iter().zip(&serial.frames).enumerate() {
                assert!(p.0 == s.0, "{name}: dmx of frame {k} with {threads} threads");
                assert!(p.1 == s.1, "{name}: render buffer of frame {k} with {threads} threads");
            }
        }
        serial
    }

    /// Channels of the built-in runs (20k rgb heads; many chunks per frame).
    const PLUGIN_CHANNELS: usize = 60_000;

    #[test]
    fn every_builtin_and_the_probe_is_independent_of_the_pool_size() {
        let (table, blobs) = plugins::table();
        for p in &table {
            let run = assert_pool_independent(&p.name, PLUGIN_CHANNELS, &RuntimeConfig::default(), &blobs, &[plugins::instance(0x500 + p.index, p)]);
            assert!(run.errors.is_empty() && !run.disabled[0], "{}: {:?}", p.name, run.errors);
        }
        // All of them stacked (each sees the previous ones' output as its base).
        let all: Vec<ModifierInstance> = table.iter().map(|p| plugins::instance(0x600 + p.index, p)).collect();
        let run = assert_pool_independent("stack", PLUGIN_CHANNELS, &RuntimeConfig::default(), &blobs, &all);
        assert!(run.errors.is_empty());
    }

    /// A scalar plugin that calls `pm.budget` trunc(groupIndex · p1) + p2
    /// times per sample, aborts when groupIndex == p0 (line = group) and
    /// writes out = base0 · 0.5.
    fn failing_plugin() -> PluginBlob {
        let wat = r#"(module
  (import "env" "memory" (memory 1))
  (import "env" "abort" (func $abort (param i32 i32 i32 i32)))
  (import "pm" "budget" (func $budget))
  (import "pm" "log" (func $log (param i32 i32)))
  (global $heap (mut i32) (i32.const 1024))
  (global $p0 (mut f32) (f32.const -1))
  (global $p1 (mut f32) (f32.const 0))
  (global $p2 (mut f32) (f32.const 0))
  (data (i32.const 28) "\0a\00\00\00h\00e\00l\00l\00o\00")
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
    (global.set $p0 (f32.load offset=0 (local.get $ptr)))
    (global.set $p1 (f32.load offset=4 (local.get $ptr)))
    (global.set $p2 (f32.load offset=8 (local.get $ptr))))
  (func (export "pm_render") (param $ctx i32) (param $s i32) (param $n i32) (param $out i32)
    (local $i i32) (local $sp i32) (local $g f32) (local $k i32)
    (block $done (loop $samples
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      (local.set $sp (i32.add (local.get $s) (i32.mul (local.get $i) (i32.const 80))))
      (local.set $g (f32.load offset=12 (local.get $sp)))
      (if (f32.eq (local.get $g) (global.get $p0))
        (then (call $abort (i32.const 32) (i32.const 32) (i32.trunc_f32_s (local.get $g)) (i32.const 0))))
      (local.set $k (i32.add (i32.trunc_f32_s (f32.mul (local.get $g) (global.get $p1))) (i32.trunc_f32_s (global.get $p2))))
      (block $bd (loop $bl
        (br_if $bd (i32.le_s (local.get $k) (i32.const 0)))
        (call $budget)
        (local.set $k (i32.sub (local.get $k) (i32.const 1)))
        (br $bl)))
      (f32.store (i32.add (local.get $out) (i32.mul (local.get $i) (i32.const 4)))
        (f32.mul (f32.load offset=32 (local.get $sp)) (f32.const 0.5)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $samples)))))"#;
        PluginBlob { hash: "failing".into(), wasm: wat::parse_str(wat).expect("valid wat") }
    }

    /// A scalar instance of the failing plugin with params `p` under the
    /// scale modifier's settings, followed by a probe instance.
    fn failing_stack(p: [f32; 3]) -> Vec<ModifierInstance> {
        let mut m = scale::modifier(1, Signature::Scalar);
        m.plugin = 0;
        m.params = p.to_vec();
        let mut probe = scale::modifier(2, Signature::Scalar);
        probe.plugin = 1;
        probe.params = vec![0.1, 1.0, 0.0];
        vec![m, probe]
    }

    #[test]
    fn aborts_and_budget_overruns_mid_frame_are_independent_of_the_pool_size() {
        let (table, mut blobs) = plugins::table();
        let probe = blobs.remove(plugins::find(&table, "probe").index as usize);
        let blobs = vec![failing_plugin(), probe];
        // 30k channels = 59 strips (group 0..58), 20 units per sample (cheap
        // overruns; the default 2,000 behaves the same, only slower).
        let channels = 30_000;
        let config = RuntimeConfig { budget_per_sample: 20, ..RuntimeConfig::default() };
        // Abort in strip 40.
        let abort = assert_pool_independent("abort", channels, &config, &blobs, &failing_stack([40.0, 0.0, 1.0]));
        assert_eq!(abort.disabled, vec![true, false]);
        assert!(matches!(&abort.errors[..], [RuntimeEvent::PluginError { message, .. }] if message.contains(":40:")), "{:?}", abort.errors);
        // Budget: one unit per group index, overrun in strip 50.
        let overrun = assert_pool_independent("overrun", channels, &config, &blobs, &failing_stack([-1.0, 1.0, 0.0]));
        assert_eq!(overrun.disabled, vec![true, false]);
        assert!(matches!(&overrun.errors[..], [RuntimeEvent::PluginError { message, .. }] if message.contains("budget")), "{:?}", overrun.errors);
        // Exactly 20 units per sample: fits (base budget unused).
        let fits = assert_pool_independent("fits", channels, &config, &blobs, &failing_stack([-1.0, 0.0, 20.0]));
        assert!(fits.errors.is_empty());
    }
}
