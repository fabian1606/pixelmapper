// ── Correctness at scale ─────────────────────────
//
// Guards the chaser stage of `EffectEngine::render` for large layouts (the
// million-channels work: shared chaser evaluation, cached per-sample data,
// threading must keep these green). Scenarios come from `support/scale.rs`.
//
// - Always on: 10,000 channels.
// - Opt-in (`#[ignore]`): the same checks at 1,000,000 channels, run with
//   `cargo test --release --test scale -- --ignored` (from rs-engine/).
//
// Every check compares each channel's `dmx_buffer` byte with
//   (a) the straightforward reference: `EffectEngine::chaser_value` of the
//       channel's own config + `remap_range`, and
//   (b) for sample channels at unambiguous times, a first-principles value
//       computed from the step values alone (integer arithmetic).

#[path = "support/scale.rs"]
mod scale;

use rs_engine_core::engine::EffectEngine;
use rs_engine_core::runtime::NullRuntime;
use rs_engine_core::signatures::remap_range;
use scale::{Variant, UNIVERSE};

/// Channels of the always-on tests.
const SMALL: usize = 10_000;
/// Channels of the opt-in tests.
const LARGE: usize = 1_000_000;

/// Render times (ms): frame starts, step starts (fade begins, factor 0),
/// mid-fade, fade ends, loop wrap, and a run of 16 ms frames.
fn render_times() -> Vec<f32> {
    let mut times = vec![0.0, 16.0, 125.0, 249.0, 250.0, 251.0, 375.0, 499.0, 500.0, 501.0, 1000.0, 1125.0, 1375.0, 1499.0, 1500.0, 1750.0, 1999.0, 2000.0, 2125.0, 7777.0];
    times.extend((0..40).map(|f| 1900.0 + f as f32 * 16.0));
    times
}

/// Builds the scenario (NullRuntime: no modifiers).
fn engine(channels: usize, variant: Variant, ranged: bool) -> EffectEngine {
    scale::build(channels, variant, ranged, Box::new(NullRuntime)).engine
}

/// Asserts every DMX byte equals the per-channel reference at `time_ms`
/// (unused slots of every universe stay 0).
fn assert_reference(e: &EffectEngine, channels: usize, variant: Variant, ranged: bool, time_ms: f32) {
    let (speed_ms, beat_time, bpm) = (e.speed_time(time_ms), e.beat_time(time_ms), e.clock.bpm());
    assert_eq!(e.dmx_buffer.len(), scale::strip_count(channels) * UNIVERSE, "DMX buffer size");
    let mut expected = vec![0u8; e.dmx_buffer.len()];
    for i in 0..channels {
        let v = EffectEngine::chaser_value(&scale::chaser_of(variant, i), speed_ms, beat_time, bpm).clamp(0.0, 255.0);
        let (lo, hi) = scale::range_of(i, ranged);
        expected[scale::dmx_index(i)] = remap_range(v, lo, hi) as u8;
    }
    if let Some(b) = (0..expected.len()).find(|&b| e.dmx_buffer[b] != expected[b]) {
        panic!("{variant:?} at t = {time_ms} ms: DMX byte {b} is {}, reference {}", e.dmx_buffer[b], expected[b]);
    }
}

/// Static own values: every channel shows exactly its own value.
fn check_own_static(channels: usize) {
    let mut e = engine(channels, Variant::OwnStatic, false);
    for t in [0.0, 16.0, 1234.0] {
        e.render(t, 16.0);
        for i in 0..channels {
            assert_eq!(e.dmx_buffer[scale::dmx_index(i)], scale::own_value(i), "channel {i} at t = {t} ms");
        }
        assert_reference(&e, channels, Variant::OwnStatic, false, t);
    }
    // Every byte value 0–255 occurs.
    let mut seen = [false; 256];
    for i in 0..channels {
        seen[e.dmx_buffer[scale::dmx_index(i)] as usize] = true;
    }
    assert!(seen.iter().all(|&s| s), "not every value 0–255 occurs");
}

/// Expected value of a playing chaser from first principles at beat times
/// where it is unambiguous (120 bpm, 1-beat steps, ½-beat fade, loop).
fn first_principles(steps: [u8; scale::STEPS], time_ms: f32) -> Option<u8> {
    let s = |k: usize| steps[k % scale::STEPS] as u32;
    let mid = |a: u32, b: u32| ((a + b) / 2) as u8;
    match time_ms as u32 {
        // Beat 0.25: step 0 halfway through its fade from step 3 (loop).
        125 => Some(mid(s(3), s(0))),
        // Beat 1.0: step 1 starts, fade factor 0 → still step 0.
        500 => Some(s(0) as u8),
        // Beat 2.25: step 2 halfway through its fade from step 1.
        1125 => Some(mid(s(1), s(2))),
        // Beat 2.75: step 2 after its fade completed.
        1375 => Some(s(2) as u8),
        // Beat 3.5: fade of step 3 just completed.
        1750 => Some(s(3) as u8),
        // Beat 4.25: loop wrap, step 0 halfway from step 3.
        2125 => Some(mid(s(3), s(0))),
        _ => None,
    }
}

/// Playing chasers (own or shared config): every channel matches the
/// reference at every render time, and sample channels the first-principles value.
fn check_playing(channels: usize, variant: Variant) {
    let mut e = engine(channels, variant, true);
    // Sample channels with the default range (first principles are unremapped).
    let probes: Vec<usize> = [1, 2, 3, 7, 511, 512, 1021, channels / 2 + 1, channels - 1]
        .into_iter()
        .filter(|&i| i < channels && scale::range_of(i, true) == (0, 255))
        .collect();
    let mut principled = 0;
    for t in render_times() {
        e.render(t, 16.0);
        assert_reference(&e, channels, variant, true, t);
        for &i in &probes {
            let steps = match variant {
                Variant::OwnPlaying => scale::own_steps(i),
                _ => scale::SHARED_STEPS,
            };
            if let Some(v) = first_principles(steps, t) {
                assert_eq!(e.dmx_buffer[scale::dmx_index(i)], v, "{variant:?}: channel {i} at t = {t} ms (first principles)");
                principled += 1;
            }
        }
    }
    assert!(principled > 0, "no first-principles checks ran");
    // Ranged channels really are remapped (value 255 → 235, 0 → 16).
    e.render(1375.0, 16.0);
    let mut ranged = (0..channels).step_by(scale::RANGED_EVERY).map(|i| e.dmx_buffer[scale::dmx_index(i)]);
    assert!(ranged.all(|v| (scale::RANGE.0..=scale::RANGE.1).contains(&v)), "ranged channel outside its range");
}

// ── Always on (10k) ──────────────────────────────

#[test]
fn own_static_values_10k() {
    check_own_static(SMALL);
}

#[test]
fn own_playing_values_10k() {
    check_playing(SMALL, Variant::OwnPlaying);
}

#[test]
fn shared_playing_chaser_10k() {
    check_playing(SMALL, Variant::SharedPlaying);
}

// ── Opt-in (1M) ──────────────────────────────────

#[test]
#[ignore = "1M channels; run with `cargo test --release --test scale -- --ignored`"]
fn own_static_values_1m() {
    check_own_static(LARGE);
}

#[test]
#[ignore = "1M channels; run with `cargo test --release --test scale -- --ignored`"]
fn own_playing_values_1m() {
    check_playing(LARGE, Variant::OwnPlaying);
}

#[test]
#[ignore = "1M channels; run with `cargo test --release --test scale -- --ignored`"]
fn shared_playing_chaser_1m() {
    check_playing(LARGE, Variant::SharedPlaying);
}
