// ── Scale scenarios ──────────────────────────────
//
// Generator of large engine scenarios (up to 1,000,000 DMX channels) over the
// public engine API only, shared by the scale tests (`tests/scale.rs`) and the
// render benchmark (`examples/render_bench.rs`):
//   - layout: `n` channels as RGB pixel strips, one fixture = one universe
//     strip of 170 pixels (510 channels, DMX slots 0–509 of its universe),
//     fixtures on a square grid; the last strip may be shorter,
//   - chasers: "own values" (one `ChannelEntry` per channel with its own
//     static value or its own 4 playing steps) or "shared" (one config for
//     every channel),
//   - effects / modifier helpers for the benchmark cases.
//
// Include with `#[path = "support/scale.rs"] mod scale;` (tests) or
// `#[path = "../tests/support/scale.rs"] mod scale;` (examples). Not every
// includer uses every helper, hence the `dead_code` allowance.

#![allow(dead_code)]

use std::time::{Duration, Instant};

use rs_engine_core::bin_protocol::NO_FINE_BYTE;
use rs_engine_core::blend::ElementBlend;
use rs_engine_core::distribution::{Distribution, Mode};
use rs_engine_core::effects::{EffectDef, LayerTiming};
use rs_engine_core::engine::{ChannelEntry, EffectEngine, LayoutChannelEntry, LayoutEntry, ModifierInstance};
use rs_engine_core::motion::{Easing, Envelope, Front, MotionKind, Segment};
use rs_engine_core::motion_front::{Pass, Sequence};
use rs_engine_core::runtime::{sample, FrameCtx, ModifierRuntime, RuntimeError, Sample};
use rs_engine_core::signatures::Signature;
use rs_engine_core::texture::{Anchor, SparkleMode, Texture, TextureKind, STRENGTH_LUT_SIZE, TEXTURE_PARAM_COUNT};
use rs_engine_core::texture_units::{TextureUnit, TextureUnits};
use rs_engine_core::texture_wave::{WaveOffset, WaveShape};
use rs_engine_core::types::{BlendMode, ChaserConfig, OutputMode, Playback, SpeedConfig, SpeedMode};
use rs_engine_core::view::ViewFace;

// ── Constants ────────────────────────────────────

/// RGB pixels per strip (= per universe).
pub const PIXELS_PER_STRIP: usize = 170;
/// Channels per strip (3 per pixel).
pub const CHANNELS_PER_STRIP: usize = PIXELS_PER_STRIP * 3;
/// DMX slots per universe.
pub const UNIVERSE: usize = 512;
/// Tempo of every scenario (1 beat = 500 ms).
pub const BPM: f32 = 120.0;
/// Steps of a playing chaser.
pub const STEPS: usize = 4;
/// Step length of a playing chaser in beats.
pub const STEP_BEATS: f32 = 1.0;
/// Fade length of a playing chaser in beats.
pub const FADE_BEATS: f32 = 0.5;
/// Every `RANGED_EVERY`-th channel of a ranged layout has a non-default range.
pub const RANGED_EVERY: usize = 5;
/// Range of the ranged channels.
pub const RANGE: (u8, u8) = (16, 235);

// ── Channel addressing ───────────────────────────

/// DMX index of channel `i` (strip `i / 510`, slot `i % 510` of its universe).
pub fn dmx_index(i: usize) -> usize {
    (i / CHANNELS_PER_STRIP) * UNIVERSE + i % CHANNELS_PER_STRIP
}

/// Number of strips (fixtures) holding `channels` channels.
pub fn strip_count(channels: usize) -> usize {
    channels.div_ceil(CHANNELS_PER_STRIP)
}

/// (range_min, range_max) of channel `i` in a layout built with `ranged`.
pub fn range_of(i: usize, ranged: bool) -> (u8, u8) {
    if ranged && i % RANGED_EVERY == 0 { RANGE } else { (0, 255) }
}

// ── Values ───────────────────────────────────────

/// Murmur3 finalizer (index hashing).
fn fmix32(mut h: u32) -> u32 {
    h ^= h >> 16;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2_ae35);
    h ^ (h >> 16)
}

/// Own value 0–255 of key `k`: a hash, but every block of 256 consecutive
/// keys is a permutation of 0–255 (odd multiplier), so all values occur.
pub fn own_byte(k: usize) -> u8 {
    (fmix32((k / 256) as u32).wrapping_add((k as u32).wrapping_mul(167)) & 0xff) as u8
}

/// Static programmed value of channel `i` ("own values").
pub fn own_value(i: usize) -> u8 {
    own_byte(i)
}

/// The 4 playing step values of channel `i` ("own values").
pub fn own_steps(i: usize) -> [u8; STEPS] {
    std::array::from_fn(|k| own_byte(i.wrapping_mul(STEPS).wrapping_add(k).wrapping_add(0x5bd1)))
}

/// Step values of the shared playing chaser.
pub const SHARED_STEPS: [u8; STEPS] = [255, 0, 128, 64];
/// Value of the shared static chaser.
pub const SHARED_VALUE: u8 = 200;

/// Beat-mode speed of `beats`.
pub fn beat_speed(beats: f32) -> SpeedConfig {
    SpeedConfig { mode: SpeedMode::Beat, time_ms: 500.0, beat_value: beats, beat_offset: 0.0 }
}

/// Static chaser showing `value`.
pub fn static_chaser(value: u8) -> ChaserConfig {
    ChaserConfig {
        step_values: vec![value as f32],
        steps_count: 1,
        active_edit_step: 0,
        is_playing: false,
        step_duration: beat_speed(STEP_BEATS),
        fade_duration: beat_speed(FADE_BEATS),
        step_lengths: vec![],
        playback: Playback::Loop,
        cycle: 0.0,
        section: 0.0,
    }
}

/// Playing chaser over `steps` (beat mode, 1-beat steps, ½-beat fade, loop).
pub fn playing_chaser(steps: [u8; STEPS]) -> ChaserConfig {
    ChaserConfig {
        step_values: steps.iter().map(|&v| v as f32).collect(),
        steps_count: STEPS,
        active_edit_step: 0,
        is_playing: true,
        step_duration: beat_speed(STEP_BEATS),
        fade_duration: beat_speed(FADE_BEATS),
        step_lengths: vec![],
        playback: Playback::Loop,
        cycle: 0.0,
        section: 0.0,
    }
}

// ── Variants ─────────────────────────────────────

/// How the channels are programmed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Variant {
    /// Every channel its own static value (one `ChannelEntry` each).
    OwnStatic,
    /// Every channel its own 4 playing steps (one `ChannelEntry` each).
    OwnPlaying,
    /// One static config for all channels (one `ChannelEntry`).
    SharedStatic,
    /// One playing config for all channels (one `ChannelEntry`).
    SharedPlaying,
}

/// Chaser config of channel `i` under `variant` (the reference's view).
pub fn chaser_of(variant: Variant, i: usize) -> ChaserConfig {
    match variant {
        Variant::OwnStatic => static_chaser(own_value(i)),
        Variant::OwnPlaying => playing_chaser(own_steps(i)),
        Variant::SharedStatic => static_chaser(SHARED_VALUE),
        Variant::SharedPlaying => playing_chaser(SHARED_STEPS),
    }
}

/// Channel packet entries of `channels` channels under `variant`.
pub fn channel_entries(channels: usize, variant: Variant) -> Vec<ChannelEntry> {
    match variant {
        Variant::OwnStatic | Variant::OwnPlaying => {
            (0..channels).map(|i| ChannelEntry { dmx_indices: vec![dmx_index(i)], chaser: chaser_of(variant, i) }).collect()
        }
        Variant::SharedStatic | Variant::SharedPlaying => {
            vec![ChannelEntry { dmx_indices: (0..channels).map(dmx_index).collect(), chaser: chaser_of(variant, 0) }]
        }
    }
}

// ── Layout ───────────────────────────────────────

/// `channels` channels as RGB strips on a square grid of fixtures; each strip
/// runs horizontally across its grid cell. `ranged`: every 5th channel gets
/// the range `RANGE` (exercises the per-channel remap).
pub fn layout(channels: usize, ranged: bool) -> Vec<LayoutEntry> {
    let strips = strip_count(channels);
    let cols = ((strips as f64).sqrt().ceil() as usize).max(1);
    (0..strips)
        .map(|g| {
            let first = g * CHANNELS_PER_STRIP;
            let count = (channels - first).min(CHANNELS_PER_STRIP);
            let (fx, fy) = ((g % cols) as f32 / cols as f32, (g / cols) as f32 / cols as f32);
            let channels = (0..count)
                .map(|c| {
                    let (i, head) = (first + c, c / 3);
                    let (range_min, range_max) = range_of(i, ranged);
                    LayoutChannelEntry {
                        dmx_index: dmx_index(i),
                        // RED, GREEN, BLUE.
                        channel_type_id: (c % 3) as u8,
                        world_x: fx + head as f32 / PIXELS_PER_STRIP as f32 / cols as f32,
                        world_y: fy,
                        world_z: 0.0,
                        resolution: 1,
                        fine_offsets: [NO_FINE_BYTE, NO_FINE_BYTE],
                        range_min,
                        range_max,
                        head_index: head as u32,
                    }
                })
                .collect();
            LayoutEntry { group_index: g, id_hash: fmix32(0x1000 + g as u32), channels }
        })
        .collect()
}

// ── Engine ───────────────────────────────────────

/// A built scenario and the time its syncs took.
pub struct Built {
    pub engine: EffectEngine,
    pub sync_layout: Duration,
    pub sync_channels: Duration,
}

/// Engine with `channels` channels programmed as `variant`, clock at `BPM`.
pub fn build(channels: usize, variant: Variant, ranged: bool, runtime: Box<dyn ModifierRuntime>) -> Built {
    let mut engine = EffectEngine::with_runtime(runtime);
    engine.reset_clock(BPM);
    let entries = layout(channels, ranged);
    let t = Instant::now();
    engine.sync_layout(entries);
    let sync_layout = t.elapsed();
    let entries = channel_entries(channels, variant);
    let t = Instant::now();
    engine.sync_channels(entries);
    let sync_channels = t.elapsed();
    Built { engine, sync_layout, sync_channels }
}

// ── Effects (benchmark) ──────────────────────────

/// A travel segment across the whole room (band front, 2 passes).
pub fn travel_segment() -> Segment {
    let (kind, origin, target, radius) = (MotionKind::Travel, (0.0, 0.0), (1.0, 1.0), 0.0);
    Segment {
        start: 0.0,
        end: 1.0,
        view: ViewFace::Top,
        blend: ElementBlend::from_id(0),
        row: 0,
        kind,
        front: Front::Band,
        origin,
        target,
        radius,
        width: 0.0,
        envelope: Envelope { attack: 0.2, hold: 0.2, release: 0.2, gap: 0.4, repeat: 2 },
        easing: Easing::Linear,
        strength: 1.0,
        distribution: Segment::distribution_for(kind, origin, target, radius, vec![], 0),
        head_ranks: vec![],
        // Motion features (0x17 v9) off: the segment behaves as before them.
        pass: Pass::Through,
        arms: 1,
        twist: 0.0,
        origins: vec![],
        sequence: Sequence::Together,
        random: None,
        curve: vec![],
    }
}

/// A texture of `kind` over the whole room (progress anchor, full strength).
pub fn texture(kind: TextureKind, key: u32) -> Texture {
    let mut params = [0.0f32; TEXTURE_PARAM_COUNT];
    params[0] = 0.5;
    params[1] = 1.0;
    params[2] = 0.5;
    params[4] = 0.2;
    params[5] = 8.0;
    Texture {
        start: 0.0,
        end: 1.0,
        view: ViewFace::Top,
        blend: ElementBlend::from_id(0),
        row: 0,
        kind,
        anchor: Anchor::Progress,
        area: (0.5, 0.5, 1.0, 1.0),
        strength: [1.0; STRENGTH_LUT_SIZE],
        params,
        key,
        // Texture features (0x17 v9) off; the strobe keeps its random
        // (scatter) offset, as before them.
        unit: TextureUnit::Pixel,
        sparkle_mode: SparkleMode::Flash,
        wave_shape: WaveShape::Hard,
        wave_offset: WaveOffset::Random,
        arrow: None,
        units: TextureUnits::default(),
    }
}

/// An effect on every fixture with `segments` and `textures` (4-beat loops).
pub fn effect(key: u32, segments: Vec<Segment>, textures: Vec<Texture>) -> EffectDef {
    let timing = LayerTiming { speed: beat_speed(4.0), playback: Playback::Loop, cycle: 0.0 };
    EffectDef { key, channel_types: vec![], fixture_mask: None, motion: timing, texture: timing, chaser_cycle: None, segments, textures }
}

/// Case "1 effect with a segment".
pub fn effects_segment() -> Vec<EffectDef> {
    vec![effect(1, vec![travel_segment()], vec![])]
}

/// Case "segment + noise texture".
pub fn effects_segment_noise() -> Vec<EffectDef> {
    vec![effect(1, vec![travel_segment()], vec![texture(TextureKind::Noise, 7)])]
}

/// Case "3 heavy effects": 3 segments + noise + sparkle each.
pub fn effects_heavy() -> Vec<EffectDef> {
    (1..=3u32)
        .map(|k| {
            let textures = vec![texture(TextureKind::Noise, k * 10), texture(TextureKind::Sparkle, k * 10 + 1)];
            effect(k, vec![travel_segment(), travel_segment(), travel_segment()], textures)
        })
        .collect()
}

// ── Modifiers (benchmark) ────────────────────────

/// A modifier instance on every fixture (linear distribution, 4-beat cycle,
/// scale × multiply) running plugin 0 of the runtime.
pub fn modifier(key: u32, signature: Signature) -> ModifierInstance {
    ModifierInstance {
        key,
        plugin: 0,
        signature,
        output: OutputMode::Scale,
        blend: BlendMode::Multiply,
        strength: 1.0,
        speed: beat_speed(4.0),
        distribution: Distribution { mode: Mode::Linear, origin: (0.0, 0.0), end: (1.0, 1.0), ..Default::default() },
        channel_types: vec![],
        fixture_mask: None,
        params: vec![],
        view: ViewFace::Top,
        disabled: false,
    }
}

/// Cheap native stand-in for a plugin (one sine per sample), so a modifier
/// case measures the engine's own per-sample overhead.
pub struct NativeStandIn;

impl ModifierRuntime for NativeStandIn {
    fn prepare(&mut self, _: u32, _: u32, _: &[f32]) -> Result<(), RuntimeError> {
        Ok(())
    }

    fn render(&mut self, _: u32, _: &FrameCtx, samples: &[Sample], arity: usize, out: &mut [f32]) -> Result<(), RuntimeError> {
        for (i, s) in samples.iter().enumerate() {
            let v = (s.0[sample::PHASE] * std::f32::consts::TAU).sin() * 0.5 + 0.5;
            out[i * arity..i * arity + arity].fill(v);
        }
        Ok(())
    }
}
