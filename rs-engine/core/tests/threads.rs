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

#[path = "support/scale.rs"]
mod scale;
#[path = "support/stacks.rs"]
mod stacks;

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
