// ── Golden rig ───────────────────────────────────
//
// Builders for the Rust golden scenarios, all over the public engine API
// (no packets): the mixed test rig (multi-head strips with RGB / RGBW /
// RGBA / CMY heads, 8- and 16-bit moving heads, range-remapped channels, a
// strip across the universe 1/2 boundary), chaser configs, effect elements
// and modifier instances.

#![allow(dead_code)]

use rs_engine_core::blend::ElementBlend;
use rs_engine_core::distribution::Distribution;
use rs_engine_core::effects::{EffectDef, LayerTiming};
use rs_engine_core::engine::{ChannelEntry, EffectEngine, LayoutChannelEntry, LayoutEntry, ModifierInstance};
use rs_engine_core::motion::{Easing, Envelope, Front, MotionKind, Segment};
use rs_engine_core::motion_front::{Pass, Sequence};
use rs_engine_core::signatures::Signature;
use rs_engine_core::texture::{Anchor, SparkleMode, Texture, TextureKind, STRENGTH_LUT_SIZE, TEXTURE_PARAM_COUNT};
use rs_engine_core::texture_units::{TextureUnit, TextureUnits};
use rs_engine_core::texture_wave::{WaveOffset, WaveShape};
use rs_engine_core::types::{BlendMode, ChaserConfig, OutputMode, Playback, SpeedConfig, SpeedMode};
use rs_engine_core::view::ViewFace;

// ── Channel types ────────────────────────────────

pub const RED: u8 = 0;
pub const GREEN: u8 = 1;
pub const BLUE: u8 = 2;
pub const WHITE: u8 = 3;
pub const AMBER: u8 = 6;
pub const CYAN: u8 = 8;
pub const MAGENTA: u8 = 9;
pub const YELLOW: u8 = 10;
pub const DIMMER: u8 = 13;
pub const PAN: u8 = 14;
pub const TILT: u8 = 15;
pub const ZOOM: u8 = 20;

/// "No fine byte" marker of `fine_offsets`.
pub const NO_FINE: usize = rs_engine_core::bin_protocol::NO_FINE_BYTE;

/// Meters per world unit of every golden rig (room / ctx slot 18).
pub const METERS_PER_UNIT: f32 = 12.0;

// ── Speeds and chasers ───────────────────────────

/// Speed in beats.
pub fn beats(value: f32) -> SpeedConfig {
    SpeedConfig { mode: SpeedMode::Beat, time_ms: 1000.0, beat_value: value, beat_offset: 0.0 }
}

/// Speed in beats with a beat offset.
pub fn beats_offset(value: f32, offset: f32) -> SpeedConfig {
    SpeedConfig { beat_offset: offset, ..beats(value) }
}

/// Speed in milliseconds.
pub fn millis(ms: f32) -> SpeedConfig {
    SpeedConfig { mode: SpeedMode::Time, time_ms: ms, beat_value: 1.0, beat_offset: 0.0 }
}

/// Static chaser (one step).
pub fn fixed(value: f32) -> ChaserConfig {
    ChaserConfig {
        step_values: vec![value],
        steps_count: 1,
        active_edit_step: 0,
        is_playing: false,
        step_duration: beats(1.0),
        fade_duration: beats(0.0),
        step_lengths: vec![],
        playback: Playback::Loop,
        cycle: 0.0,
        section: 0.0,
    }
}

/// Playing chaser over `values` with a step length and fade.
pub fn playing(values: &[f32], step: SpeedConfig, fade: SpeedConfig) -> ChaserConfig {
    ChaserConfig {
        step_values: values.to_vec(),
        steps_count: values.len(),
        is_playing: values.len() > 1,
        step_duration: step,
        fade_duration: fade,
        ..fixed(0.0)
    }
}

/// Deterministic pseudo-random byte of `i` (own programmed values).
pub fn own(i: usize, salt: u32) -> f32 {
    let mut h = (i as u32).wrapping_mul(0x9e37_79b1) ^ salt.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 15;
    h = h.wrapping_mul(0x2c1b_3c6d);
    h ^= h >> 12;
    (h & 0xff) as f32
}

// ── Layout ───────────────────────────────────────

/// One coarse 8-bit channel.
pub fn ch(dmx: usize, ty: u8, head: u32, x: f32, y: f32, z: f32) -> LayoutChannelEntry {
    LayoutChannelEntry {
        dmx_index: dmx,
        channel_type_id: ty,
        world_x: x,
        world_y: y,
        world_z: z,
        resolution: 1,
        fine_offsets: [NO_FINE, NO_FINE],
        range_min: 0,
        range_max: 255,
        head_index: head,
    }
}

/// A 16-bit pair: the coarse channel and its fine byte (resolution 0).
pub fn ch16(dmx: usize, fine: usize, ty: u8, head: u32, x: f32, y: f32, z: f32) -> [LayoutChannelEntry; 2] {
    let coarse = LayoutChannelEntry { resolution: 2, fine_offsets: [fine, NO_FINE], ..ch(dmx, ty, head, x, y, z) };
    let fine = LayoutChannelEntry { resolution: 0, ..ch(fine, ty, head, x, y, z) };
    [coarse, fine]
}

/// A channel with an output range.
pub fn ranged(mut c: LayoutChannelEntry, lo: u8, hi: u8) -> LayoutChannelEntry {
    c.range_min = lo;
    c.range_max = hi;
    c
}

/// A multi-head strip: `heads` heads of `types` (in order) from `start`,
/// running from `a` to `b` at height `z`.
pub fn strip(group: usize, id_hash: u32, start: usize, heads: usize, types: &[u8], a: (f32, f32), b: (f32, f32), z: f32) -> LayoutEntry {
    let mut channels = Vec::new();
    for h in 0..heads {
        let t = if heads > 1 { h as f32 / (heads - 1) as f32 } else { 0.5 };
        let (x, y) = (a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t);
        for (k, &ty) in types.iter().enumerate() {
            channels.push(ch(start + h * types.len() + k, ty, h as u32, x, y, z));
        }
    }
    LayoutEntry { group_index: group, id_hash, channels }
}

/// The mixed golden rig (layout order = group index). DMX indices stay
/// below 1024 so frames are recorded as readable hex.
///   g0  12-head RGB strip along the front (0..36), z 0
///   g1  8-head RGBW strip on the right wall (40..72), z 0.3
///   g2  RGBA par + dimmer (80..85)
///   g3  CMY par + dimmer (90..94), z 0.6
///   g4  16-bit moving head: dimmer 16 (100/113), pan 16 (101/102),
///       tilt 16 (103/104), RGB (105..108), zoom 109
///   g5  8-bit moving head: pan 110, tilt 111, dimmer 112 ranged 20–200
///   g6  10-head RGB strip across the universe boundary (505..535), z 1
///   g7  4 single dimmers in universe 2 (700..704), the last ranged 255–0
pub fn mixed_rig() -> Vec<LayoutEntry> {
    let mut g4 = Vec::new();
    let (x4, y4, z4) = (0.3, 0.5, 0.8);
    g4.extend(ch16(100, 113, DIMMER, 0, x4, y4, z4));
    g4.extend(ch16(101, 102, PAN, 0, x4, y4, z4));
    g4.extend(ch16(103, 104, TILT, 0, x4, y4, z4));
    g4.push(ch(105, RED, 0, x4, y4, z4));
    g4.push(ch(106, GREEN, 0, x4, y4, z4));
    g4.push(ch(107, BLUE, 0, x4, y4, z4));
    g4.push(ch(109, ZOOM, 0, x4, y4, z4));
    let (x5, y5, z5) = (0.7, 0.5, 0.8);
    let g5 = vec![ch(110, PAN, 0, x5, y5, z5), ch(111, TILT, 0, x5, y5, z5), ranged(ch(112, DIMMER, 0, x5, y5, z5), 20, 200)];
    let g7 = (0..4)
        .map(|i| {
            let c = ch(700 + i, DIMMER, 0, 0.4 + 0.07 * i as f32, 0.45, 0.0);
            if i == 3 { ranged(c, 255, 0) } else { c }
        })
        .collect();
    vec![
        strip(0, 0x1001, 0, 12, &[RED, GREEN, BLUE], (0.2, 0.15), (0.8, 0.15), 0.0),
        strip(1, 0x2002, 40, 8, &[RED, GREEN, BLUE, WHITE], (0.9, 0.2), (0.9, 0.8), 0.3),
        LayoutEntry { group_index: 2, id_hash: 0x3003, channels: [RED, GREEN, BLUE, AMBER, DIMMER].iter().enumerate().map(|(k, &t)| ch(80 + k, t, 0, 0.12, 0.3, 0.0)).collect() },
        LayoutEntry { group_index: 3, id_hash: 0x4004, channels: [CYAN, MAGENTA, YELLOW, DIMMER].iter().enumerate().map(|(k, &t)| ch(90 + k, t, 0, 0.12, 0.8, 0.6)).collect() },
        LayoutEntry { group_index: 4, id_hash: 0x5005, channels: g4 },
        LayoutEntry { group_index: 5, id_hash: 0x6006, channels: g5 },
        strip(6, 0x7007, 505, 10, &[RED, GREEN, BLUE], (0.2, 0.9), (0.8, 0.95), 1.0),
        LayoutEntry { group_index: 7, id_hash: 0x8008, channels: g7 },
    ]
}

/// Number of fixtures of `mixed_rig`.
pub const MIXED_FIXTURES: usize = 8;

/// Every DMX index of a layout (coarse and fine).
pub fn all_dmx(layout: &[LayoutEntry]) -> Vec<usize> {
    layout.iter().flat_map(|f| f.channels.iter().map(|c| c.dmx_index)).collect()
}

/// Engine on `layout` with `runtime`, the clock reset to `bpm`.
pub fn engine_on(layout: Vec<LayoutEntry>, runtime: Box<dyn rs_engine_core::runtime::ModifierRuntime>, bpm: f32) -> EffectEngine {
    let mut e = EffectEngine::with_runtime(runtime);
    e.reset_clock(bpm);
    e.meters_per_unit = METERS_PER_UNIT;
    e.sync_layout(layout);
    e
}

/// One `ChannelEntry` per DMX index with `chaser(dmx)`.
pub fn per_channel(dmx: &[usize], chaser: impl Fn(usize) -> ChaserConfig) -> Vec<ChannelEntry> {
    dmx.iter().map(|&d| ChannelEntry { dmx_indices: vec![d], chaser: chaser(d) }).collect()
}

/// Static own value per channel (fine bytes included).
pub fn own_static(e: &mut EffectEngine, salt: u32) {
    let dmx: Vec<usize> = e.targets.iter().map(|t| t.dmx_index).collect();
    e.sync_channels(per_channel(&dmx, |d| fixed(own(d, salt))));
}

/// Every channel at `value` (one shared config).
pub fn all_at(e: &mut EffectEngine, value: f32) {
    let dmx: Vec<usize> = e.targets.iter().map(|t| t.dmx_index).collect();
    e.sync_channels(vec![ChannelEntry { dmx_indices: dmx, chaser: fixed(value) }]);
}

// ── Effects ──────────────────────────────────────

/// Layer timing.
pub fn timing(speed: SpeedConfig, playback: Playback, cycle: f32) -> LayerTiming {
    LayerTiming { speed, playback, cycle }
}

/// A motion segment with defaults (travel band left → right, whole window).
pub fn segment(kind: MotionKind, origin: (f32, f32), target: (f32, f32), radius: f32) -> Segment {
    Segment {
        start: 0.0,
        end: 1.0,
        view: ViewFace::Top,
        blend: ElementBlend::Add,
        row: 0,
        kind,
        front: Front::Band,
        origin,
        target,
        radius,
        width: 0.0,
        envelope: Envelope { attack: 0.25, hold: 0.25, release: 0.25, gap: 0.25, repeat: 1 },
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

/// A pattern segment with fixture ranks (and optional head ranks).
pub fn pattern(ranks: Vec<i32>, rank_count: u32, head_ranks: Vec<Vec<i32>>) -> Segment {
    let mut s = segment(MotionKind::Pattern, (0.0, 0.0), (1.0, 0.0), 0.0);
    s.distribution = Segment::distribution_for(MotionKind::Pattern, (0.0, 0.0), (1.0, 0.0), 0.0, ranks, rank_count);
    s.head_ranks = head_ranks;
    s
}

/// Rebuilds the distribution after changing kind/origin/target/radius.
pub fn redistribute(mut s: Segment) -> Segment {
    if s.kind != MotionKind::Pattern {
        s.distribution = Segment::distribution_for(s.kind, s.origin, s.target, s.radius, vec![], 0);
    }
    s
}

/// A texture with the default params of its kind, full strength.
pub fn texture(kind: TextureKind, anchor: Anchor, key: u32) -> Texture {
    let mut params = [0.0f32; TEXTURE_PARAM_COUNT];
    match kind {
        // frequency, variation, coherence, sync, hardness, rate
        TextureKind::Noise => params[..6].copy_from_slice(&[0.5, 1.0, 0.0, 0.0, 0.2, 8.0]),
        // density, decay
        TextureKind::Sparkle => params[..2].copy_from_slice(&[0.4, 0.5]),
        // rate, flash, scatter
        TextureKind::Strobe => params[..3].copy_from_slice(&[0.25, 0.5, 0.3]),
    }
    Texture {
        start: 0.0,
        end: 1.0,
        view: ViewFace::Top,
        blend: ElementBlend::Multiply,
        row: 0,
        kind,
        anchor,
        area: (0.5, 0.4, 0.4, 0.3),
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

/// Strength LUT ramping 0 → 1 → 0.3 over the texture's window.
pub fn ramp_lut() -> [f32; STRENGTH_LUT_SIZE] {
    let mut lut = [0.0f32; STRENGTH_LUT_SIZE];
    for (i, v) in lut.iter_mut().enumerate() {
        let t = i as f32 / (STRENGTH_LUT_SIZE - 1) as f32;
        *v = if t < 0.5 { t * 2.0 } else { 1.0 - (t - 0.5) * 1.4 };
    }
    lut
}

/// An effect on every fixture and intensity type.
pub fn effect(key: u32, motion: LayerTiming, texture_timing: LayerTiming, segments: Vec<Segment>, textures: Vec<Texture>) -> EffectDef {
    EffectDef { key, channel_types: vec![], fixture_mask: None, motion, texture: texture_timing, chaser_cycle: None, segments, textures }
}

/// Fixture mask of `n` fixtures with `on` set.
pub fn mask(n: usize, on: &[usize]) -> Option<Vec<bool>> {
    Some((0..n).map(|g| on.contains(&g)).collect())
}

// ── Modifiers ────────────────────────────────────

/// A modifier instance on all fixtures (linear distribution, beat speed).
pub fn instance(key: u32, plugin: u32, signature: Signature, output: OutputMode, blend: BlendMode, params: Vec<f32>) -> ModifierInstance {
    ModifierInstance {
        key,
        plugin,
        signature,
        output,
        blend,
        strength: 0.8,
        speed: beats(2.0),
        distribution: Distribution { mode: rs_engine_core::distribution::Mode::Linear, origin: (0.1, 0.1), end: (0.9, 0.9), ..Default::default() },
        channel_types: vec![],
        fixture_mask: None,
        params,
        view: ViewFace::Top,
        disabled: false,
    }
}
