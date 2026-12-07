// ── Effects ──────────────────────────────────────
//
// Render stage of the effect editor's motion and texture layers
// (effect-editor plan §3.3). Runs after the chaser base values and before
// the legacy modifiers:
//   1. targets of an effect = its channel types on its fixtures (mask by
//      group index), every coarse channel one sample at its head position,
//   2. motion mask per sample (motion.rs),
//   3. the mask scales intensity channels only (color + dimmer, plan D7),
//   4. active textures scale the same channels (texture.rs); their
//      strength is weighted by the anchor (front = the summed mask,
//      space = the area rectangle).
// Other channel types pass through unchanged. View faces are per element
// (ABI 8): every motion segment and texture reads the target's projection
// onto its own face (`view.rs`); `top` reads the world x/y as before (an
// all-top effect is bit-identical to the engine before view faces), other
// faces read the engine's `ViewCache`. Segments in different faces still
// blend into one mask. Element blend modes (ABI 9, `blend.rs`): segments
// and textures arrive sorted bottom → top by timeline row; motion composites
// from 0, texture gains from 1, and the mask is scaled by the texture result.
// Texture units (ABI 12, packet 0x17 v8): a head the texture's unit table
// maps to a unit samples with the unit's seed, position and phase, so every
// head of a unit gets the same value; other heads keep the per-head seed at
// their own position. The anchor weight always uses the head's own point.

use std::collections::HashMap;

use crate::motion::{mask, Segment};
use crate::texture::{gain, Texture};
use crate::timing::layer_progress;
use crate::types::{Playback, RenderTarget, SpeedConfig, SpeedMode};
use crate::view::{face_bit, FacePoints, ViewCache, ViewFace, VIEW_FACE_COUNT};

/// Highest intensity channel type id: RED (0) … INDIGO (12) and DIMMER (13).
pub const LAST_INTENSITY_TYPE: u8 = 13;

/// True for channel types the mask and textures scale (color + dimmer).
pub fn is_intensity(channel_type_id: u8) -> bool {
    channel_type_id <= LAST_INTENSITY_TYPE
}

/// Timing of one layer (motion or texture) as sent in packet 0x17.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LayerTiming {
    pub speed: SpeedConfig,
    pub playback: Playback,
    /// Common restart length in the layer's unit (0 = none).
    pub cycle: f32,
}

impl LayerTiming {
    /// Progress 0–1 of the layer (plan §2.3).
    pub fn progress(&self, beat_time: f32, time_ms: f32) -> f32 {
        layer_progress(&self.speed, self.playback, self.cycle, beat_time, time_ms)
    }
}

/// Motion and texture of one category on a fixture set (packet 0x17).
#[derive(Debug, Clone, PartialEq)]
pub struct EffectDef {
    /// FNV-1a of the effect id (texture seeds).
    pub key: u32,
    /// Channel types of the effect's category (empty = all).
    pub channel_types: Vec<u8>,
    /// Targeted fixtures by group index (`None` = all).
    pub fixture_mask: Option<Vec<bool>>,
    pub motion: LayerTiming,
    pub texture: LayerTiming,
    pub segments: Vec<Segment>,
    pub textures: Vec<Texture>,
}

impl EffectDef {
    /// True when the effect applies to fixture `group`.
    pub fn targets_group(&self, group: usize) -> bool {
        self.fixture_mask.as_ref().map(|m| m.get(group).copied().unwrap_or(false)).unwrap_or(true)
    }

    /// True when the effect scales channel `t`.
    pub fn scales(&self, t: &RenderTarget) -> bool {
        t.resolution > 0
            && is_intensity(t.channel_type_id)
            && (self.channel_types.is_empty() || self.channel_types.contains(&t.channel_type_id))
            && self.targets_group(t.group_index)
    }

    /// Set of view faces its segments and textures compute in (`face_bit`).
    pub fn faces(&self) -> u8 {
        let segs = self.segments.iter().map(|s| face_bit(s.view));
        segs.chain(self.textures.iter().map(|t| face_bit(t.view))).fold(0, |a, b| a | b)
    }
}

/// Position of target `i` in every face of `faces`: `top` = world x/y,
/// other faces from the cache (projected on the fly when not cached).
fn sample_points(views: &ViewCache, faces: u8, i: usize, t: &RenderTarget) -> FacePoints {
    let mut points = FacePoints::default();
    for id in 0..VIEW_FACE_COUNT as u8 {
        if faces & (1 << id) == 0 {
            continue;
        }
        let face = ViewFace::from_id(id);
        let p = match views.face(face).and_then(|f| f.targets.get(i)) {
            Some(&p) => p,
            None if face == ViewFace::Top => (t.world_x, t.world_y),
            None => face.project(t.world_x, t.world_y, t.world_z),
        };
        points.set(face, p);
    }
    points
}

/// Context of the effects stage (borrowed from the engine).
pub struct EffectsFrame<'a> {
    pub targets: &'a [RenderTarget],
    /// Fixture id hashes by group index (texture seeds).
    pub fixture_hashes: &'a [u32],
    /// Projected target positions per view face (must hold every face an
    /// effect uses; missing faces project on the fly).
    pub views: &'a ViewCache,
    pub beat_time: f32,
    pub time_ms: f32,
}

/// Applies every effect to `buf` (working values 0–255). `seed_of` gives the
/// per-head texture seed of (fixture hash, head, texture key).
pub fn render_effects(effects: &[EffectDef], frame: &EffectsFrame, buf: &mut [f32], seed_of: impl Fn(u32, usize, u32) -> u32) {
    let mut perms: HashMap<usize, Vec<u32>> = HashMap::new();
    let mut active: Vec<(&Texture, f32)> = Vec::new();
    for effect in effects {
        let motion_p = effect.motion.progress(frame.beat_time, frame.time_ms);
        let texture_p = effect.texture.progress(frame.beat_time, frame.time_ms);
        active.clear();
        active.extend(effect.textures.iter().filter_map(|t| t.strength_at(texture_p).map(|k| (t, k))).filter(|(_, k)| *k > 0.0));
        if effect.segments.is_empty() && active.is_empty() {
            continue; // mask 1 and no texture: nothing changes
        }
        let time_mode = effect.texture.speed.mode == SpeedMode::Time;
        // Faces any segment or texture of the effect computes in.
        let faces = effect.faces();
        for (i, t) in frame.targets.iter().enumerate().filter(|(_, t)| effect.scales(t)) {
            let points = sample_points(frame.views, faces, i, t);
            let m = mask(&effect.segments, motion_p, &points, t.group_index, t.head_index, &mut perms);
            let mut factor = m;
            if factor > 0.0 {
                let hash = frame.fixture_hashes.get(t.group_index).copied().unwrap_or(0);
                // Texture stack bottom → top, starting at 1 (no change).
                let mut stack = 1.0f32;
                for &(tex, k) in &active {
                    // The texture's own face (area, noise position).
                    let (x, y) = points.get(tex.view);
                    let k = k * tex.anchor_weight(x, y, m);
                    if k <= 0.0 {
                        continue; // no strength here: transparent
                    }
                    // Seed / point / phase of the head's unit, or of the head itself.
                    let s = tex.sample(t.group_index, t.head_index, x, y, || seed_of(hash, t.head_index, tex.key));
                    let n = tex.value(&s, frame.beat_time, frame.time_ms, time_mode);
                    stack = tex.blend.apply(stack, gain(k, n));
                }
                factor = m * stack;
            }
            scale_channel(buf, t, factor);
        }
    }
}

/// Multiplies a (coarse, optional fine) channel by `factor`.
fn scale_channel(buf: &mut [f32], t: &RenderTarget, factor: f32) {
    if (factor - 1.0).abs() < 1e-7 || t.dmx_index >= buf.len() {
        return;
    }
    let fine = if t.resolution > 1 && t.fine_offsets[0] != 0xFFFF && t.fine_offsets[0] < buf.len() { Some(t.fine_offsets[0]) } else { None };
    let factor = factor.clamp(0.0, 1.0);
    match fine {
        Some(f) => {
            // 16-bit: scale the combined value.
            let v = (buf[t.dmx_index].clamp(0.0, 255.0) * 256.0 + buf[f].clamp(0.0, 255.0)) * factor;
            buf[t.dmx_index] = (v / 256.0).floor();
            buf[f] = (v - buf[t.dmx_index] * 256.0).round().clamp(0.0, 255.0);
        }
        None => buf[t.dmx_index] *= factor,
    }
}

#[cfg(test)]
#[path = "effects_tests.rs"]
mod tests;
