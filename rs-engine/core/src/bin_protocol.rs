// ── Binary protocol ──────────────────────────────
//
// Payload parsers (the 5-byte framing header is stripped by the caller).
// See architecture/binary-protocol.md.
//   0x14 TYPE_LAYOUT_BIN     fixtures, channels, heads (v2)
//   0x15 TYPE_CHAN_BIN       chaser configs
//   0x16 TYPE_MODIFIERS_BIN  modifier instances (replaces TYPE_FX_BIN)
//   0x17 TYPE_EFFECTS_BIN    effect motion + texture layers (effect editor, v8)
//   0x18 TYPE_INTENSITY_BIN  intensity factors (master / group dimmers)
//   0x19 TYPE_OVERRIDES_BIN  fader overrides (final output, ADR 0005 D1)
//   0x1A TYPE_HIGHLIGHT_BIN  highlight blink slots (final output, ADR 0005 D1)

use crate::blend::ElementBlend;
use crate::distribution::{Distribution, Grouping, Mode, Scope};
use crate::effects::{EffectDef, LayerTiming};
use crate::engine::{ChannelEntry, EffectEngine, LayoutChannelEntry, LayoutEntry, ModifierInstance};
use crate::output_layers::HighlightSlot;
use crate::motion::{Easing, Envelope, Front, MotionKind, Segment};
use crate::motion_front::{Pass, RandomOrigins, Sequence, MAX_ARMS, MAX_RANDOM_ORIGINS};
use crate::signatures::Signature;
use crate::texture::{Anchor, SparkleMode, Texture, TextureKind, STRENGTH_LUT_SIZE, TEXTURE_PARAM_COUNT};
use crate::texture_units::{TextureUnit, TextureUnits};
use crate::texture_wave::{WaveOffset, WaveShape};
use crate::types::{BlendMode, ChaserConfig, EffectDirection, OutputMode, Playback, SpeedConfig, SpeedMode};
use crate::view::ViewFace;

/// Current version byte of the modifiers packet (v3: view face byte per instance).
pub const MODIFIERS_BIN_VERSION: u8 = 3;
/// Previous version byte (distribution block, ADR A20, no view face = top); still parsed.
pub const MODIFIERS_BIN_VERSION_V2: u8 = 2;
/// Legacy version byte (direction block); still parsed and mapped.
pub const MODIFIERS_BIN_VERSION_V1: u8 = 1;
/// Version byte of the effects packet (0x17; v5: view face byte per motion
/// segment and per texture; v6: blend byte and timeline row per element;
/// v7: motion features; v8: texture features — units, sparkle mode, wave
/// shape / offset, arrow).
pub const EFFECTS_BIN_VERSION: u8 = 8;
/// Pattern rank entry head of packet 0x17 v3: the rank applies to every head.
pub const ALL_HEADS: u16 = 0xFFFF;

// ── Cursor ───────────────────────────────────────

/// Little-endian byte reader.
struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(data: &'a [u8]) -> Self { Self { data, pos: 0 } }

    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let bytes: [u8; N] = self.data.get(self.pos..self.pos + N)?.try_into().ok()?;
        self.pos += N;
        Some(bytes)
    }

    fn u8(&mut self) -> Option<u8> { self.take::<1>().map(|b| b[0]) }
    fn u16(&mut self) -> Option<u16> { self.take::<2>().map(u16::from_le_bytes) }
    fn u32(&mut self) -> Option<u32> { self.take::<4>().map(u32::from_le_bytes) }
    fn f32(&mut self) -> Option<f32> { self.take::<4>().map(f32::from_le_bytes) }

    /// `u8 mode (0 time, 1 beat); f32 timeMs, beatValue, beatOffset`. The
    /// former `infinite` (2) and unknown ids parse as a beat length of 0,
    /// which is static (frozen phase, chaser shows its active step).
    fn speed(&mut self) -> Option<SpeedConfig> {
        let id = self.u8()?;
        let (time_ms, beat_value, beat_offset) = (self.f32()?, self.f32()?, self.f32()?);
        Some(match id {
            0 => SpeedConfig { mode: SpeedMode::Time, time_ms, beat_value, beat_offset },
            1 => SpeedConfig { mode: SpeedMode::Beat, time_ms, beat_value, beat_offset },
            _ => SpeedConfig { mode: SpeedMode::Beat, time_ms, beat_value: 0.0, beat_offset },
        })
    }

    /// Layer timing of packet 0x17: `speed; u8 playback; f32 cycle`.
    fn layer_timing(&mut self) -> Option<LayerTiming> {
        Some(LayerTiming { speed: self.speed()?, playback: Playback::from_id(self.u8()?), cycle: self.f32()?.max(0.0) })
    }

    /// Fixture mask: `u16 maskBytes (0 = all); u8[] mask` (bit i = group i).
    fn fixture_mask(&mut self) -> Option<Option<Vec<bool>>> {
        let mask_bytes = self.u16()? as usize;
        if mask_bytes == 0 {
            return Some(None);
        }
        let mut mask = Vec::with_capacity(mask_bytes * 8);
        for _ in 0..mask_bytes {
            let b = self.u8()?;
            for bit in 0..8 {
                mask.push(b & (1 << bit) != 0);
            }
        }
        Some(Some(mask))
    }

    /// v1 direction block, mapped onto a distribution:
    /// `u8 direction; f32 originX, originY, angle, fanning; u8 reverse`.
    fn legacy_direction(&mut self) -> Option<Distribution> {
        let direction = EffectDirection::from_id(self.u8()?);
        let origin = (self.f32()?, self.f32()?);
        let angle = self.f32()?;
        let fanning = self.f32()?;
        let reverse = self.u8()? != 0;
        // The handle length is the former fanning (one cycle per `fanning`).
        let len = if direction == EffectDirection::Angular { 0.1 } else { fanning };
        let end = (origin.0 + angle.cos() * len, origin.1 + angle.sin() * len);
        let mode = match direction {
            _ if fanning == 0.0 => Mode::None,
            EffectDirection::Linear => Mode::Linear,
            EffectDirection::Radial => Mode::Radial,
            EffectDirection::Symmetrical => Mode::Mirror,
            EffectDirection::Angular => Mode::Conical,
            EffectDirection::None => Mode::None,
        };
        Some(Distribution { mode, origin, end, reverse, ..Default::default() })
    }

    /// v2 distribution block (see `parse_modifiers_bin`); ranks by layout index.
    fn distribution(&mut self) -> Option<Distribution> {
        let scope = if self.u8()? == 1 { Scope::Within } else { Scope::Across };
        let mode = Mode::from_id(self.u8()?);
        let origin = (self.f32()?, self.f32()?);
        let end = (self.f32()?, self.f32()?);
        let reverse = self.u8()? != 0;
        let grouping = Grouping::from_id(self.u8()?);
        let grouping_n = (self.u8()? as u32).max(1);
        let grouping_seed = self.u32()?;
        let within_order = self.u8()? == 1;
        let entries = self.u16()? as usize;
        let mut ranks: Vec<i32> = Vec::new();
        let mut rank_count = 0u32;
        for _ in 0..entries {
            let index = self.u16()? as usize;
            let rank = self.u16()? as i32;
            if ranks.len() <= index {
                ranks.resize(index + 1, -1);
            }
            ranks[index] = rank;
            rank_count = rank_count.max(rank as u32 + 1);
        }
        Some(Distribution { scope, mode, origin, end, reverse, grouping, grouping_n, grouping_seed, within_order, ranks, rank_count })
    }

    fn chaser(&mut self) -> Option<ChaserConfig> {
        let steps_count = self.u8()? as usize;
        let active_edit_step = self.u8()? as usize;
        let is_playing = self.u8()? != 0;
        let step_duration = self.speed()?;
        let fade_duration = self.speed()?;
        let mut step_values = Vec::with_capacity(steps_count);
        for _ in 0..steps_count {
            step_values.push(self.f32()?);
        }
        // v2 (ABI 2): playback, common cycle, per-step lengths.
        let playback = Playback::from_id(self.u8()?);
        let cycle = self.f32()?.max(0.0);
        let length_count = self.u8()? as usize;
        let mut step_lengths = Vec::with_capacity(length_count);
        for _ in 0..length_count {
            step_lengths.push(self.f32()?);
        }
        Some(ChaserConfig { step_values, steps_count, active_edit_step, is_playing, step_duration, fade_duration, step_lengths, playback, cycle })
    }
}

// ── Layout (0x14, v3) ────────────────────────────

/// Parses fixtures → channels:
/// `f32 metersPerUnit; u16 count; { u16 group; u32 idHash; u16 channels;
/// { u16 dmx; u8 type; f32 x; f32 y; f32 z; u8 resolution; u16 fine0;
/// u16 fine1; u8 rangeMin; u8 rangeMax; u16 head } }` (v3 adds
/// `metersPerUnit` and `z`, ABI v1.3).
pub fn parse_layout_bin(engine: &mut EffectEngine, data: &[u8]) -> i32 {
    fn parse(c: &mut Cursor) -> Option<(f32, Vec<LayoutEntry>)> {
        let meters_per_unit = c.f32()?;
        let count = c.u16()? as usize;
        let mut entries = Vec::with_capacity(count);
        for _ in 0..count {
            let group_index = c.u16()? as usize;
            let id_hash = c.u32()?;
            let n = c.u16()? as usize;
            let mut channels = Vec::with_capacity(n);
            for _ in 0..n {
                channels.push(LayoutChannelEntry {
                    dmx_index: c.u16()? as usize,
                    channel_type_id: c.u8()?,
                    world_x: c.f32()?,
                    world_y: c.f32()?,
                    world_z: c.f32()?,
                    resolution: c.u8()?,
                    fine_offsets: [c.u16()? as usize, c.u16()? as usize],
                    range_min: c.u8()?,
                    range_max: c.u8()?,
                    head_index: c.u16()?,
                });
            }
            entries.push(LayoutEntry { group_index, id_hash, channels });
        }
        Some((meters_per_unit, entries))
    }
    match parse(&mut Cursor::new(data)) {
        Some((meters_per_unit, entries)) => {
            let n = entries.len() as i32;
            engine.meters_per_unit = meters_per_unit;
            engine.sync_layout(entries);
            n
        }
        None => -1,
    }
}

// ── Channels (0x15, v2) ──────────────────────────

/// Parses chaser configs shared by several DMX indices:
/// `u16 count; { u16 n; u16[] dmx; chaser }` with `chaser = u8 steps;
/// u8 activeEditStep; u8 isPlaying; speed stepDuration; speed fadeDuration;
/// f32[steps] values; u8 playback; f32 cycle; u8 lengthCount;
/// f32[lengthCount] stepLengths` (v2 appends the last four fields).
pub fn parse_channels_bin(engine: &mut EffectEngine, data: &[u8]) -> i32 {
    fn parse(c: &mut Cursor) -> Option<Vec<ChannelEntry>> {
        let count = c.u16()? as usize;
        let mut entries = Vec::with_capacity(count);
        for _ in 0..count {
            let n = c.u16()? as usize;
            let mut dmx_indices = Vec::with_capacity(n);
            for _ in 0..n {
                dmx_indices.push(c.u16()? as usize);
            }
            entries.push(ChannelEntry { dmx_indices, chaser: c.chaser()? });
        }
        Some(entries)
    }
    match parse(&mut Cursor::new(data)) {
        Some(entries) => {
            let n = entries.len() as i32;
            engine.sync_channels(entries);
            n
        }
        None => -1,
    }
}

// ── Intensity (0x18) ─────────────────────────────

/// Parses intensity factors: `u32 count; { u32 dmxIndex; f32 factor }`.
/// Replaces the whole list (an empty packet = everything at full).
pub fn parse_intensity_bin(engine: &mut EffectEngine, data: &[u8]) -> i32 {
    fn parse(c: &mut Cursor) -> Option<Vec<(usize, f32)>> {
        let count = c.u32()? as usize;
        let mut entries = Vec::with_capacity(count);
        for _ in 0..count {
            entries.push((c.u32()? as usize, c.f32()?));
        }
        Some(entries)
    }
    match parse(&mut Cursor::new(data)) {
        Some(entries) => {
            let n = entries.len() as i32;
            engine.set_intensity(entries);
            n
        }
        None => -1,
    }
}

// ── Overrides (0x19) ─────────────────────────────

/// Parses fader overrides: `u32 count; { u32 dmxIndex; u8 value }`.
/// Replaces the whole list (an empty packet = no overrides). Truncated
/// payloads and trailing bytes are rejected (-1).
pub fn parse_overrides_bin(engine: &mut EffectEngine, data: &[u8]) -> i32 {
    fn parse(c: &mut Cursor) -> Option<Vec<(usize, u8)>> {
        let count = c.u32()? as usize;
        // Guard the allocation against a bogus count (5 bytes per entry).
        if count > c.data.len() / 5 { return None; }
        let mut entries = Vec::with_capacity(count);
        for _ in 0..count {
            entries.push((c.u32()? as usize, c.u8()?));
        }
        Some(entries)
    }
    let mut c = Cursor::new(data);
    match parse(&mut c) {
        Some(entries) if c.pos == data.len() => {
            let n = entries.len() as i32;
            engine.output.set_overrides(entries);
            n
        }
        _ => -1,
    }
}

// ── Highlight (0x1A) ─────────────────────────────

/// Parses the highlight: `f32 halfPeriodMs; u32 count; { u32 dmxIndex;
/// u8 on; u8 off }`. Replaces the whole list (count 0 = no highlight).
/// Truncated payloads and trailing bytes are rejected (-1).
pub fn parse_highlight_bin(engine: &mut EffectEngine, data: &[u8]) -> i32 {
    fn parse(c: &mut Cursor) -> Option<(f32, Vec<HighlightSlot>)> {
        let half_period = c.f32()?;
        let count = c.u32()? as usize;
        // Guard the allocation against a bogus count (6 bytes per entry).
        if count > c.data.len() / 6 { return None; }
        let mut slots = Vec::with_capacity(count);
        for _ in 0..count {
            slots.push(HighlightSlot { index: c.u32()? as usize, on: c.u8()?, off: c.u8()? });
        }
        Some((half_period, slots))
    }
    let mut c = Cursor::new(data);
    match parse(&mut c) {
        Some((half_period, slots)) if c.pos == data.len() => {
            let n = slots.len() as i32;
            engine.output.set_highlight(half_period as f64, slots);
            n
        }
        _ => -1,
    }
}

// ── Modifiers (0x16) ─────────────────────────────

/// Parses modifier instances:
/// `u8 version(3); u16 count; { u32 key; u8 view; u16 plugin; u8 signature;
/// u8 output; u8 blend; f32 strength; speed; distribution; u8 nTypes;
/// u8[] types; u16 maskBytes (0 = all); u8[] mask; u16 nParams; f32[] params }`
/// with `distribution = u8 scope; u8 mode; f32 originX, originY, endX, endY;
/// u8 reverse; u8 groupingKind; u8 groupingN; u32 groupingSeed;
/// u8 withinOffset; u16 rankEntries; { u16 fixtureIndex; u16 rank }`.
/// `view` is the instance's view face (`ViewFace::from_id`, unknown = top).
/// Version 2 (no view byte, top) and version 1 (direction block instead of
/// distribution, top) are mapped.
pub fn parse_modifiers_bin(engine: &mut EffectEngine, data: &[u8]) -> i32 {
    fn parse(c: &mut Cursor) -> Option<Vec<ModifierInstance>> {
        let version = c.u8()?;
        if version != MODIFIERS_BIN_VERSION && version != MODIFIERS_BIN_VERSION_V2 && version != MODIFIERS_BIN_VERSION_V1 {
            return None;
        }
        let count = c.u16()? as usize;
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            let key = c.u32()?;
            // v3: view face of the instance (older versions: top).
            let view = if version == MODIFIERS_BIN_VERSION { ViewFace::from_id(c.u8()?) } else { ViewFace::Top };
            let plugin = c.u16()? as u32;
            let signature = Signature::from_id(c.u8()?)?;
            let output = OutputMode::from_id(c.u8()?);
            let blend = BlendMode::from_id(c.u8()?);
            let strength = c.f32()?.clamp(0.0, 1.0);
            let speed = c.speed()?;
            let distribution = if version == MODIFIERS_BIN_VERSION_V1 { c.legacy_direction()? } else { c.distribution()? };
            let n_types = c.u8()? as usize;
            let mut channel_types = Vec::with_capacity(n_types);
            for _ in 0..n_types {
                channel_types.push(c.u8()?);
            }
            let fixture_mask = c.fixture_mask()?;
            let n_params = c.u16()? as usize;
            let mut params = Vec::with_capacity(n_params);
            for _ in 0..n_params {
                params.push(c.f32()?);
            }
            out.push(ModifierInstance {
                key, plugin, signature, output, blend, strength, speed, distribution, channel_types, fixture_mask, params, view,
                disabled: false,
            });
        }
        Some(out)
    }
    match parse(&mut Cursor::new(data)) {
        Some(instances) => {
            let n = instances.len() as i32;
            engine.sync_modifiers(instances);
            n
        }
        None => -1,
    }
}

// ── Effects (0x17) ───────────────────────────────

/// Parses effects (motion + texture layers of the effect editor):
/// `u8 version(8); u16 count; { u32 key; u8 nTypes; u8[] types;
/// u16 maskBytes; u8[] mask; timing motion; timing texture;
/// u16 nSegments; segment[]; u16 nTextures; texture[] }` with
/// `timing = speed; u8 playback; f32 cycle`,
/// `segment = f32 start, end; u8 view; u8 blend; u16 row; u8 kind; u8 front; f32 originX, originY,
/// targetX, targetY, radius, width; f32 attack, hold, release, gap;
/// u16 repeat; u8 easing; f32 strength; u8 order; u8 fold; u16 rankCount;
/// u16 rankEntries; { u16 fixtureIndex; u16 head; u16 rank }; u8 pass;
/// u8 arms; f32 twist; u8 originMode; u8 sequence; u8 originCount;
/// u32 originSeed; f32 boundsX0, boundsY0, boundsX1, boundsY1;
/// u16 nOrigins; { f32 x, y }[]; u16 curveLen; u16[] curve` (ranks
/// already resolved and folded in the host; head 0xFFFF = every head of
/// the fixture; v7 tail: pass 0 through / 1 fill / 2 clear, rotate arms
/// and twist, expand origins mode 0 handles / 1 random with sequence
/// 0 together / 1 chain, the extra origins after `origin`, the random
/// count, seed and selection bounds, and the easing curve LUT as
/// value × 65535, 0 entries = the easing enum) and `texture = f32 start, end; u8 view; u8 blend; u16 row; u8 kind;
/// u8 anchor; f32 areaX, areaY, areaW, areaH; f32[32] strength LUT;
/// f32[8] params; u8 unit; u8 sparkleMode; u8 waveShape; u8 waveOffset;
/// u8 hasArrow; f32 fromX, fromY, toX, toY; u16 nUnits; { u32 id; f32 x;
/// f32 y; f32 phase }[]; u16 nEntries; { u16 fixtureIndex; u16 head;
/// u16 unit }[]` (v8 tail: unit 0 pixel / 1 fixture / 2 group / 3 all /
/// 4 cells is informational, the unit table maps the heads; sparkleMode
/// 0 flash / 1 dropout; waveShape 0 hard / 1 soft / 2 pump; waveOffset
/// 0 none / 1 random / 2 alternate / 3 direction; the arrow is zeros when
/// hasArrow = 0 and ignored when non-finite; entries map a fixture (head
/// 0xFFFF = every head) or one head to a unit, entries past nUnits are
/// ignored). `view` is the element's view face (`ViewFace::from_id`,
/// unknown = top): a segment's origin / target / ranks and a texture's area
/// are in that face's canvas coordinates. `blend` = `ElementBlend::from_id`,
/// `row` = timeline row (0 = top); elements composite bottom → top. Kind
/// 4 = pulse. Only version 8 is accepted. See
/// architecture/binary-protocol.md.
pub fn parse_effects_bin(engine: &mut EffectEngine, data: &[u8]) -> i32 {
    fn segment(c: &mut Cursor) -> Option<Segment> {
        let start = c.f32()?;
        let end = c.f32()?;
        // v5: view face of the segment.
        let view = ViewFace::from_id(c.u8()?);
        // v6: blend mode and timeline row.
        let blend = ElementBlend::from_id(c.u8()?);
        let row = c.u16()?;
        let kind = MotionKind::from_id(c.u8()?);
        let front = Front::from_id(c.u8()?);
        let origin = (c.f32()?, c.f32()?);
        let target = (c.f32()?, c.f32()?);
        let radius = c.f32()?;
        let width = c.f32()?.max(0.0);
        let envelope = Envelope { attack: c.f32()?, hold: c.f32()?, release: c.f32()?, gap: c.f32()?, repeat: (c.u16()? as u32).max(1) };
        let easing = Easing::from_id(c.u8()?);
        let strength = c.f32()?.clamp(0.0, 1.0);
        // Pattern: order kind and fold are informational (the host resolves
        // and folds the ranks); s = rank / rankCount.
        let _order = c.u8()?;
        let _fold = c.u8()?;
        let rank_count = c.u16()? as u32;
        let entries = c.u16()? as usize;
        let mut ranks: Vec<i32> = Vec::new();
        let mut head_ranks: Vec<Vec<i32>> = Vec::new();
        for _ in 0..entries {
            let index = c.u16()? as usize;
            let head = c.u16()?;
            let rank = c.u16()? as i32;
            if head == ALL_HEADS {
                if ranks.len() <= index {
                    ranks.resize(index + 1, -1);
                }
                ranks[index] = rank;
            } else {
                if head_ranks.len() <= index {
                    head_ranks.resize(index + 1, Vec::new());
                }
                let heads = &mut head_ranks[index];
                if heads.len() <= head as usize {
                    heads.resize(head as usize + 1, -1);
                }
                heads[head as usize] = rank;
            }
        }
        // v7: pass, rotate arms / twist, expand origins, easing curve.
        let pass = Pass::from_id(c.u8()?);
        let arms = (c.u8()? as u32).clamp(1, MAX_ARMS);
        let twist = c.f32()?;
        let twist = if twist.is_finite() { twist } else { 0.0 };
        let origin_mode = c.u8()?;
        let sequence = Sequence::from_id(c.u8()?);
        let count = (c.u8()? as u32).clamp(1, MAX_RANDOM_ORIGINS);
        let seed = c.u32()?;
        let bounds = (c.f32()?, c.f32()?, c.f32()?, c.f32()?);
        let n_origins = c.u16()? as usize;
        let mut origins = Vec::with_capacity(n_origins);
        for _ in 0..n_origins {
            origins.push((c.f32()?, c.f32()?));
        }
        let curve_len = c.u16()? as usize;
        let mut curve = Vec::with_capacity(curve_len);
        for _ in 0..curve_len {
            curve.push(c.u16()? as f32 / 65535.0);
        }
        // Random origins only for an expand; handles keep `origins`.
        let random = (kind == MotionKind::Expand && origin_mode == 1).then_some(RandomOrigins { count, seed, bounds });
        let origins = if kind == MotionKind::Expand && random.is_none() { origins } else { Vec::new() };
        let distribution = Segment::distribution_for(kind, origin, target, radius, ranks, rank_count);
        Some(Segment {
            start, end, view, blend, row, kind, front, origin, target, radius, width, envelope, easing, strength, distribution, head_ranks,
            pass, arms, twist, origins, sequence, random, curve,
        })
    }
    fn texture(c: &mut Cursor, key: u32) -> Option<Texture> {
        let start = c.f32()?;
        let end = c.f32()?;
        // v5: view face of the texture.
        let view = ViewFace::from_id(c.u8()?);
        // v6: blend mode and timeline row.
        let blend = ElementBlend::from_id(c.u8()?);
        let row = c.u16()?;
        let kind = TextureKind::from_id(c.u8()?);
        let anchor = Anchor::from_id(c.u8()?);
        let area = (c.f32()?, c.f32()?, c.f32()?, c.f32()?);
        let mut strength = [0.0f32; STRENGTH_LUT_SIZE];
        for v in strength.iter_mut() {
            *v = c.f32()?;
        }
        let mut params = [0.0f32; TEXTURE_PARAM_COUNT];
        for v in params.iter_mut() {
            *v = c.f32()?;
        }
        // v8: texture features.
        let unit = TextureUnit::from_id(c.u8()?);
        let sparkle_mode = SparkleMode::from_id(c.u8()?);
        let wave_shape = WaveShape::from_id(c.u8()?);
        let wave_offset = WaveOffset::from_id(c.u8()?);
        let has_arrow = c.u8()? != 0;
        let a = (c.f32()?, c.f32()?, c.f32()?, c.f32()?);
        // A non-finite arrow counts as no arrow.
        let finite = [a.0, a.1, a.2, a.3].iter().all(|v| v.is_finite());
        let arrow = (has_arrow && finite).then_some(a);
        let mut units = TextureUnits::default();
        let n_units = c.u16()? as usize;
        for _ in 0..n_units {
            units.push_unit(c.u32()?, c.f32()?, c.f32()?, c.f32()?);
        }
        let n_entries = c.u16()? as usize;
        for _ in 0..n_entries {
            let index = c.u16()? as usize;
            let head = c.u16()?;
            let u = c.u16()? as usize;
            let head = if head == ALL_HEADS { None } else { Some(head as usize) };
            // Out-of-range unit indices are ignored by `set_entry`.
            units.set_entry(index, head, u);
        }
        Some(Texture {
            start, end, view, blend, row, kind, anchor, area, strength, params, key, unit, sparkle_mode, wave_shape, wave_offset, arrow, units,
        })
    }
    fn parse(c: &mut Cursor) -> Option<Vec<EffectDef>> {
        if c.u8()? != EFFECTS_BIN_VERSION {
            return None;
        }
        let count = c.u16()? as usize;
        let mut out = Vec::with_capacity(count);
        for _ in 0..count {
            let key = c.u32()?;
            let n_types = c.u8()? as usize;
            let mut channel_types = Vec::with_capacity(n_types);
            for _ in 0..n_types {
                channel_types.push(c.u8()?);
            }
            let fixture_mask = c.fixture_mask()?;
            let motion = c.layer_timing()?;
            let texture_timing = c.layer_timing()?;
            let n_segments = c.u16()? as usize;
            let mut segments = Vec::with_capacity(n_segments);
            for _ in 0..n_segments {
                segments.push(segment(c)?);
            }
            let n_textures = c.u16()? as usize;
            let mut textures = Vec::with_capacity(n_textures);
            for i in 0..n_textures {
                // Seed per texture: effect key mixed with the texture index.
                let tex_key = key ^ (i as u32 + 1).wrapping_mul(0x9e37_79b1);
                textures.push(texture(c, tex_key)?);
            }
            // Composite order bottom → top: highest row first (stable, so
            // elements of one row keep their order; seeds stay per index).
            segments.sort_by(|a, b| b.row.cmp(&a.row));
            textures.sort_by(|a, b| b.row.cmp(&a.row));
            out.push(EffectDef { key, channel_types, fixture_mask, motion, texture: texture_timing, segments, textures });
        }
        Some(out)
    }
    let mut c = Cursor::new(data);
    match parse(&mut c) {
        // Trailing bytes are a format mismatch, not extra effects.
        Some(effects) if c.pos == data.len() => {
            let n = effects.len() as i32;
            engine.sync_effects(effects);
            n
        }
        _ => -1,
    }
}
