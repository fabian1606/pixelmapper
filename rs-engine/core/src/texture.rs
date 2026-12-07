// ── Texture ──────────────────────────────────────
//
// The texture layer of an effect (effect-editor plan §3.3, step 4): every
// active texture (window on the texture progress) scales the value by
// `1 − k × (1 − n)` (its gain), with `n` the texture value 0–1 and `k` the
// strength curve at the texture's local progress. Several textures
// composite their gains bottom → top with their blend modes, starting from
// 1 (`blend.rs`); with only `Multiply` they multiply.
//
// Noise is a native port of `plugins/noise/modifier.ts` (params frequency,
// variation, coherence, sync, hardness; the plugin's range is replaced by
// the strength curve).
//
// Phase 5:
//   sparkle = random short flashes per head: 8 slots per beat, a slot
//     flashes with probability `density` at a random point inside it and
//     the flash decays quadratically over `decay` (0.05–2 beats). Seeded
//     per head, so it is deterministic. n = flash level (0 between flashes).
//   strobe = on/off: period `rate` in beats (beat-mode texture layer) or
//     `rate` Hz (time mode); `flash` = on fraction of a period; `scatter`
//     = per-head phase offset 0–1 of a period. n = 1 on, 0 off.
//   anchors scale the strength `k`: progress × 1, front × the summed
//     motion mask of the sample, space × the area weight (1 inside the
//     rectangle, smooth to 0 over a soft edge of 15 % of its smaller side).
//
// Texture features (packet 0x17 v8, ABI 12):
//   units (`texture_units.rs`): heads mapped to a unit share one value —
//     seed from the unit id, sample point and phase from the unit table;
//     heads without a unit keep the per-head seed and their own position.
//     Anchors stay per head.
//   noise arrow: with an arrow the patch scale is 1 / arrow length (instead
//     of lerp(8, 2.5, coherence)) and `drift` 0–1 moves the patches along
//     the arrow (drift 1 = NOISE_DRIFT_PATCHES_PER_BEAT patch lengths per
//     beat). Without an arrow noise is bit-identical to before.
//   sparkle mode: flash = the level, dropout = 1 − level (dark flashes).
//   strobe ("Wave", `texture_wave.rs`): shape hard / soft / pump and offset
//     none / random (the strobe before v8) / alternate / direction.

use crate::blend::ElementBlend;
use crate::motion::smoothstep;
use crate::texture_units::{TextureUnit, TextureUnits};
use crate::texture_wave::{arrow_axis, wave, WaveOffset, WaveShape};
use crate::timing::window;
use crate::view::ViewFace;

/// Entries of the strength LUT (sampled at `i / 31` of the texture).
pub const STRENGTH_LUT_SIZE: usize = 32;
/// Param slots per texture in packet 0x17.
pub const TEXTURE_PARAM_COUNT: usize = 8;

/// Noise param slots (see `buildEffectsBin`).
pub mod noise_param {
    pub const FREQUENCY: usize = 0;
    pub const VARIATION: usize = 1;
    pub const COHERENCE: usize = 2;
    pub const SYNC: usize = 3;
    pub const HARDNESS: usize = 4;
    /// Random steps per beat (0 → default 8, the Candle preset's 1/8 beat).
    pub const RATE: usize = 5;
    /// Drift speed 0–1 of the patches along the arrow (0 = no drift).
    pub const DRIFT: usize = 6;
}

/// Patch lengths the noise drifts per beat at drift 1.
pub const NOISE_DRIFT_PATCHES_PER_BEAT: f32 = 2.0;

/// Default noise steps per beat.
pub const DEFAULT_NOISE_RATE: f32 = 8.0;

/// Sparkle param slots.
pub mod sparkle_param {
    /// Probability 0–1 that a slot flashes.
    pub const DENSITY: usize = 0;
    /// Decay 0–1 (→ 0.05–2 beats).
    pub const DECAY: usize = 1;
}

/// Strobe param slots.
pub mod strobe_param {
    /// Period in beats (beat mode) or frequency in Hz (time mode).
    pub const RATE: usize = 0;
    /// On fraction 0–1 of a period.
    pub const FLASH: usize = 1;
    /// Per-head phase offset 0–1.
    pub const SCATTER: usize = 2;
}

/// Sparkle slots per beat.
pub const SPARKLE_SLOTS_PER_BEAT: f32 = 8.0;
/// Strobe period without a rate in beat mode (1/4 beat).
pub const DEFAULT_STROBE_BEATS: f32 = 0.25;
/// Strobe frequency without a rate in time mode.
pub const DEFAULT_STROBE_HZ: f32 = 10.0;
/// Soft edge of an area as a fraction of its smaller side.
pub const AREA_SOFT_EDGE: f32 = 0.15;

// ── Wire enums ───────────────────────────────────

/// Kind of a texture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TextureKind {
    #[default]
    Noise,
    Sparkle,
    Strobe,
}

impl TextureKind {
    /// Wire id → kind (0 noise, 1 sparkle, 2 strobe).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => TextureKind::Sparkle,
            2 => TextureKind::Strobe,
            _ => TextureKind::Noise,
        }
    }
}

/// What a texture hangs on (only `progress` before Phase 5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Anchor {
    #[default]
    Progress,
    Front,
    Space,
}

impl Anchor {
    /// Wire id → anchor (0 progress, 1 front, 2 space).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => Anchor::Front,
            2 => Anchor::Space,
            _ => Anchor::Progress,
        }
    }
}

/// What a sparkle flash does to the light.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SparkleMode {
    /// Bright flashes: n = level.
    #[default]
    Flash,
    /// Dark flashes: n = 1 − level.
    Dropout,
}

impl SparkleMode {
    /// Wire id → mode (0 flash, 1 dropout; unknown = flash).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => SparkleMode::Dropout,
            _ => SparkleMode::Flash,
        }
    }
}

// ── Texture ──────────────────────────────────────

/// Who a texture value belongs to: seed, sample point and phase (of the
/// head, or of its unit).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sample {
    /// Random seed (per head, or per unit).
    pub seed: u32,
    /// Sample point in the texture's view face.
    pub x: f32,
    pub y: f32,
    /// Phase offset 0–1 (wave offset `alternate`; 0 without a unit).
    pub phase: f32,
}

/// One texture on the texture layer (decoded from packet 0x17).
#[derive(Debug, Clone, PartialEq)]
pub struct Texture {
    /// Window on the texture progress.
    pub start: f32,
    pub end: f32,
    /// View face the texture computes in: its area and the sample position
    /// of noise / the space anchor are in this face's canvas coordinates.
    pub view: ViewFace,
    /// How the texture's gain combines with the textures in the rows below it.
    pub blend: ElementBlend,
    /// Timeline row (0 = top). `parse_effects_bin` sorts the textures
    /// bottom → top (highest row first), the order they composite in.
    pub row: u16,
    pub kind: TextureKind,
    pub anchor: Anchor,
    /// Area of the `space` anchor: center x, y and size w, h (world units).
    pub area: (f32, f32, f32, f32),
    /// Strength over the texture's duration.
    pub strength: [f32; STRENGTH_LUT_SIZE],
    pub params: [f32; TEXTURE_PARAM_COUNT],
    /// Seed of the texture (effect key + index).
    pub key: u32,
    /// v8: how the host grouped the heads (informational).
    pub unit: TextureUnit,
    /// v8: sparkle flash or dropout.
    pub sparkle_mode: SparkleMode,
    /// v8: wave (strobe) shape and per-sample offset.
    pub wave_shape: WaveShape,
    pub wave_offset: WaveOffset,
    /// v8: arrow (from x, y, to x, y) of the noise patches / wave direction.
    pub arrow: Option<(f32, f32, f32, f32)>,
    /// v8: unit table (empty = every head its own value).
    pub units: TextureUnits,
}

impl Texture {
    /// Strength `k` at texture progress `p` (`None` outside the window).
    pub fn strength_at(&self, p: f32) -> Option<f32> {
        window(self.start, self.end, p).map(|local| lut(&self.strength, local))
    }

    /// Sample of head `head_index` of fixture `group_index` at `(x, y)`:
    /// the head's unit (seed, position, phase) when the table maps it, else
    /// the per-head seed `head_seed()` at `(x, y)` with phase 0.
    pub fn sample(&self, group_index: usize, head_index: usize, x: f32, y: f32, head_seed: impl FnOnce() -> u32) -> Sample {
        match self.units.lookup(group_index, head_index) {
            Some(u) => {
                let (ux, uy) = self.units.pos[u];
                // Non-finite unit position: fall back to the head's point.
                let (sx, sy) = if ux.is_finite() && uy.is_finite() { (ux, uy) } else { (x, y) };
                Sample { seed: self.units.seed(u, self.key), x: sx, y: sy, phase: self.units.phase[u] }
            }
            None => Sample { seed: head_seed(), x, y, phase: 0.0 },
        }
    }

    /// Texture value `n` 0–1 of a sample (`Texture::sample`). `time_mode`:
    /// the texture layer runs in time mode (strobe rate in Hz).
    pub fn value(&self, s: &Sample, beat_time: f32, time_ms: f32, time_mode: bool) -> f32 {
        self.prepare(1.0).value(s, beat_time, time_ms, time_mode)
    }

    /// Sparkle value of a head's flash `level` (flash or dropout).
    #[inline]
    pub fn sparkle_value(&self, level: f32) -> f32 {
        match self.sparkle_mode {
            SparkleMode::Flash => level,
            SparkleMode::Dropout => 1.0 - level,
        }
    }

    /// Anchor weight of the strength at a sample (`mask` = summed motion mask).
    pub fn anchor_weight(&self, x: f32, y: f32, mask: f32) -> f32 {
        match self.anchor {
            Anchor::Progress => 1.0,
            Anchor::Front => mask.clamp(0.0, 1.0),
            Anchor::Space => area_weight(self.area, x, y),
        }
    }

    /// The texture with its frame strength `k` and its noise params decoded
    /// once (the effects stage calls `value` per head).
    pub fn prepare(&self, k: f32) -> PreparedTexture<'_> {
        PreparedTexture { tex: self, k, noise: Noise::from_params(&self.params) }
    }
}

/// A texture active in the current frame (see `Texture::prepare`).
#[derive(Debug, Clone, Copy)]
pub struct PreparedTexture<'a> {
    pub tex: &'a Texture,
    /// Strength at the frame's texture progress.
    pub k: f32,
    noise: Noise,
}

impl PreparedTexture<'_> {
    /// Texture value `n` 0–1 of a sample (`Texture::sample`), with the
    /// noise params decoded ahead. `time_mode`: the texture layer runs in
    /// time mode (strobe rate in Hz).
    #[inline]
    pub fn value(&self, s: &Sample, beat_time: f32, time_ms: f32, time_mode: bool) -> f32 {
        let tex = self.tex;
        match tex.kind {
            TextureKind::Noise => self.noise.value_with_arrow(s.seed, tex.key, s.x, s.y, beat_time, tex.arrow),
            TextureKind::Sparkle => tex.sparkle_value(sparkle(&tex.params, s.seed, beat_time)),
            TextureKind::Strobe => wave(&tex.params, tex.wave_shape, tex.wave_offset, tex.arrow, s, beat_time, time_ms, time_mode),
        }
    }
}

/// Weight 0–1 of a point for an area `(cx, cy, w, h)`: 1 inside, smooth to
/// 0 over the soft edge outside.
pub fn area_weight(area: (f32, f32, f32, f32), x: f32, y: f32) -> f32 {
    let (cx, cy, w, h) = area;
    let (w, h) = (w.abs(), h.abs());
    let dx = ((x - cx).abs() - w * 0.5).max(0.0);
    let dy = ((y - cy).abs() - h * 0.5).max(0.0);
    let d = (dx * dx + dy * dy).sqrt();
    let edge = (AREA_SOFT_EDGE * w.min(h)).max(0.01);
    1.0 - smoothstep(0.0, edge, d)
}

/// Decay length of a sparkle in beats for `decay` 0–1.
pub fn sparkle_decay_beats(decay: f32) -> f32 {
    let d = decay.clamp(0.0, 1.0);
    0.05 + 1.95 * d * d
}

/// Sparkle level 0–1 of a head at `beat_time` (see the module header).
///
/// The level is the maximum of `(1 − age / decay)²` over the flashes of
/// the slots `now − back ..= now` with `0 ≤ age < decay`. Flash times grow
/// with the slot index (`t0 = (k + jitter) / 8`, jitter < 1) and the term
/// shrinks monotonically with the age, so the maximum is the term of the
/// newest flash that already started: the scan runs from `now` backwards
/// and stops there (same value as scanning every slot, fewer hashes).
pub fn sparkle(params: &[f32; TEXTURE_PARAM_COUNT], seed: u32, beat_time: f32) -> f32 {
    let density = params[sparkle_param::DENSITY].clamp(0.0, 1.0);
    if density <= 0.0 {
        return 0.0;
    }
    let decay = sparkle_decay_beats(params[sparkle_param::DECAY]);
    let slot_len = 1.0 / SPARKLE_SLOTS_PER_BEAT;
    let now = (beat_time * SPARKLE_SLOTS_PER_BEAT).floor() as i64;
    let back = (decay * SPARKLE_SLOTS_PER_BEAT).ceil() as i64 + 1;
    let mut k = now;
    while k >= now - back {
        let ku = k as i32 as u32;
        if hash01(seed, ku.wrapping_mul(2).wrapping_add(11)) < density {
            let t0 = (k as f32 + hash01(seed, ku.wrapping_mul(2).wrapping_add(12))) * slot_len;
            let age = beat_time - t0;
            if age >= 0.0 {
                if age >= decay {
                    return 0.0; // this and every older flash has decayed
                }
                let f = 1.0 - age / decay;
                return 0.0f32.max(f * f);
            }
            // age < 0 (not started) or NaN (ignored, as `max` ignores it).
        }
        k -= 1;
    }
    0.0
}

/// Strobe state 0 / 1 of a head (see the module header): the hard wave
/// with the random (scatter) offset, as before v8.
pub fn strobe(params: &[f32; TEXTURE_PARAM_COUNT], seed: u32, beat_time: f32, time_ms: f32, time_mode: bool) -> f32 {
    let s = Sample { seed, x: 0.0, y: 0.0, phase: 0.0 };
    wave(params, WaveShape::Hard, WaveOffset::Random, None, &s, beat_time, time_ms, time_mode)
}

/// Linear lookup into a strength LUT at `t` ∈ [0, 1].
pub fn lut(table: &[f32; STRENGTH_LUT_SIZE], t: f32) -> f32 {
    let x = t.clamp(0.0, 1.0) * (STRENGTH_LUT_SIZE - 1) as f32;
    let i = (x.floor() as usize).min(STRENGTH_LUT_SIZE - 2);
    let f = x - i as f32;
    (table[i] + (table[i + 1] - table[i]) * f).clamp(0.0, 1.0)
}

/// Applies one texture: `v × (1 − k × (1 − n))`.
pub fn apply(v: f32, k: f32, n: f32) -> f32 {
    v * gain(k, n)
}

/// Gain of one texture: `1 − k × (1 − n)` (1 = no change).
pub fn gain(k: f32, n: f32) -> f32 {
    1.0 - k.clamp(0.0, 1.0) * (1.0 - n.clamp(0.0, 1.0))
}

// ── Noise ────────────────────────────────────────

/// Prepared noise params (plugin `prepare`).
#[derive(Debug, Clone, Copy)]
pub struct Noise {
    /// Bend exponent: (1 − frequency)^k = ½.
    k: f32,
    variation: f32,
    coherence: f32,
    sync: f32,
    hardness: f32,
    rate: f32,
    /// Drift speed 0–1 along the arrow.
    drift: f32,
}

impl Noise {
    /// Reads the param slots (see `noise_param`).
    pub fn from_params(p: &[f32; TEXTURE_PARAM_COUNT]) -> Self {
        let frequency = p[noise_param::FREQUENCY].clamp(0.01, 0.99);
        let rate = p[noise_param::RATE];
        Self {
            k: 0.5f32.ln() / (1.0 - frequency).ln(),
            variation: p[noise_param::VARIATION].clamp(0.0, 1.0),
            coherence: p[noise_param::COHERENCE].clamp(0.0, 1.0),
            sync: p[noise_param::SYNC].clamp(0.0, 1.0),
            hardness: p[noise_param::HARDNESS].clamp(0.0, 1.0),
            rate: if rate > 0.0 { rate } else { DEFAULT_NOISE_RATE },
            drift: p[noise_param::DRIFT].clamp(0.0, 1.0),
        }
    }

    /// Shapes an even random value: frequency bend, then variation contrast.
    fn shape(&self, u: f32) -> f32 {
        let b = u.clamp(0.0, 1.0).powf(self.k);
        if self.variation >= 1.0 {
            return b;
        }
        (0.5 + (b - 0.5) / self.variation.max(1e-3)).clamp(0.0, 1.0)
    }

    /// Shaped random steps of one key at (jittered) time `t`.
    pub fn steps(&self, key: u32, t: f32) -> f32 {
        let kf = t.floor();
        let f = t - kf;
        let k = kf as i32 as u32;
        let a = self.shape(hash01(key, k.wrapping_mul(2).wrapping_add(7)));
        let w = 1.0 - self.hardness;
        if f < 1.0 - w {
            return a;
        }
        let b = self.shape(hash01(key, k.wrapping_add(1).wrapping_mul(2).wrapping_add(7)));
        lerp(a, b, smooth((f - (1.0 - w)) / w.max(1e-3)))
    }

    /// Noise value 0–1 of one sample. `seed` = per fixture head (who shares
    /// a value), `tex_seed` = the texture (patch offset), clock = beat time.
    pub fn value(&self, seed: u32, tex_seed: u32, x: f32, y: f32, beat_time: f32) -> f32 {
        self.value_with_arrow(seed, tex_seed, x, y, beat_time, None)
    }

    /// `value` with an optional arrow (from x, y, to x, y): the arrow length
    /// is the patch size and the patches drift along it (module header).
    /// `None` (or a non-finite arrow) = the plain `value`.
    pub fn value_with_arrow(&self, seed: u32, tex_seed: u32, x: f32, y: f32, beat_time: f32, arrow: Option<(f32, f32, f32, f32)>) -> f32 {
        let r = beat_time * self.rate;
        // Timing jitter per key (sync 1: everything steps on the beat).
        let t = r + self.jitter(seed);
        let v = self.steps(seed, t);
        if self.coherence > 0.0 {
            // Patches on the stage (the plugin's spatial branch at the base size).
            let (px, py) = self.patch_point_at(tex_seed, x, y, arrow, beat_time);
            let coh = noise3(px, py, r * 0.35) * 0.7 + 0.5;
            return self.blend_patch(v, coh);
        }
        v.clamp(0.0, 1.0)
    }

    // ── Split evaluation (effects stage caches the static parts) ──

    /// Step clock per beat (`r = beat_time × rate`).
    pub fn rate(&self) -> f32 {
        self.rate
    }

    /// True when the patch (coherence) branch runs.
    pub fn has_patches(&self) -> bool {
        self.coherence > 0.0
    }

    /// Timing jitter of a key (static per head).
    pub fn jitter(&self, seed: u32) -> f32 {
        hash01(seed, 1) * (1.0 - self.sync)
    }

    /// Shaped random values of steps `k` and `k + 1` of a key.
    pub fn step_pair(&self, key: u32, k: u32) -> (f32, f32) {
        let a = self.shape(hash01(key, k.wrapping_mul(2).wrapping_add(7)));
        let b = self.shape(hash01(key, k.wrapping_add(1).wrapping_mul(2).wrapping_add(7)));
        (a, b)
    }

    /// `steps` from its step pair at fraction `f` of step `k`.
    #[inline]
    pub fn steps_from(&self, a: f32, b: f32, f: f32) -> f32 {
        let w = 1.0 - self.hardness;
        if f < 1.0 - w {
            return a;
        }
        lerp(a, b, smooth((f - (1.0 - w)) / w.max(1e-3)))
    }

    /// Patch-space point of a sample without an arrow (static per head and texture).
    pub fn patch_point(&self, tex_seed: u32, x: f32, y: f32) -> (f32, f32) {
        self.patch_point_at(tex_seed, x, y, None, 0.0)
    }

    /// Patch-space point of a sample at `beat_time`: without a (finite)
    /// arrow the base patch size; with one the patch size is the arrow
    /// length and the patches drift along it (module header).
    pub fn patch_point_at(&self, tex_seed: u32, x: f32, y: f32, arrow: Option<(f32, f32, f32, f32)>, beat_time: f32) -> (f32, f32) {
        let o = (tex_seed & 0xff) as f32 * 0.37;
        let (px, py, s) = match valid_arrow(arrow) {
            // Arrow: patch size = arrow length, drift along it.
            Some(a) => {
                let (dx, dy, len) = arrow_axis(a);
                let shift = self.drift * len * NOISE_DRIFT_PATCHES_PER_BEAT * beat_time;
                (x - dx * shift, y - dy * shift, 1.0 / len)
            }
            None => (x, y, lerp(8.0, 2.5, self.coherence)),
        };
        (px * s + o, py * s + o)
    }

    /// True when the patch point does not move with the clock (no arrow, or
    /// no drift): the effects cache may then keep it per head.
    pub fn patch_is_static(&self, arrow: Option<(f32, f32, f32, f32)>) -> bool {
        valid_arrow(arrow).is_none() || self.drift == 0.0
    }

    /// Mixes the patch value `coh` into the step value `v` (final clamp included).
    #[inline]
    pub fn blend_patch(&self, v: f32, coh: f32) -> f32 {
        lerp(v, self.shape(coh), self.coherence).clamp(0.0, 1.0)
    }
}

// ── Math (ports of packages/plugin-sdk/assembly/math.ts) ──

/// Linear interpolation.
fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

/// The arrow when every coordinate is finite (a non-finite arrow counts as none).
fn valid_arrow(arrow: Option<(f32, f32, f32, f32)>) -> Option<(f32, f32, f32, f32)> {
    arrow.filter(|a| [a.0, a.1, a.2, a.3].iter().all(|v| v.is_finite()))
}

/// Hermite smoothstep on [0, 1].
fn smooth(t: f32) -> f32 {
    let c = t.clamp(0.0, 1.0);
    c * c * (3.0 - 2.0 * c)
}

/// Stateless hash → [0, 1] (`seededRandom`).
pub fn seeded_random(seed: u32) -> f32 {
    let mut s = seed ^ 0xdead_beef;
    s = s.wrapping_mul(0x045d_9f3b).wrapping_add(s >> 16);
    s = s.wrapping_mul(0x045d_9f3b).wrapping_add(s >> 16);
    s ^= s >> 16;
    s as f32 / u32::MAX as f32
}

/// Hash of (seed, i) → [0, 1).
pub fn hash01(seed: u32, i: u32) -> f32 {
    seeded_random(seed ^ i.wrapping_mul(0x9e37_79b9))
}

/// Ken Perlin's permutation.
const PERM: [u8; 256] = [
    151, 160, 137, 91, 90, 15, 131, 13, 201, 95, 96, 53, 194, 233, 7, 225,
    140, 36, 103, 30, 69, 142, 8, 99, 37, 240, 21, 10, 23, 190, 6, 148,
    247, 120, 234, 75, 0, 26, 197, 62, 94, 252, 219, 203, 117, 35, 11, 32,
    57, 177, 33, 88, 237, 149, 56, 87, 174, 20, 125, 136, 171, 168, 68, 175,
    74, 165, 71, 134, 139, 48, 27, 166, 77, 146, 158, 231, 83, 111, 229, 122,
    60, 211, 133, 230, 220, 105, 92, 41, 55, 46, 245, 40, 244, 102, 143, 54,
    65, 25, 63, 161, 1, 216, 80, 73, 209, 76, 132, 187, 208, 89, 18, 169,
    200, 196, 135, 130, 116, 188, 159, 86, 164, 100, 109, 198, 173, 186, 3, 64,
    52, 217, 226, 250, 124, 123, 5, 202, 38, 147, 118, 126, 255, 82, 85, 212,
    207, 206, 59, 227, 47, 16, 58, 17, 182, 189, 28, 42, 223, 183, 170, 213,
    119, 248, 152, 2, 44, 154, 163, 70, 221, 153, 101, 155, 167, 43, 172, 9,
    129, 22, 39, 253, 19, 98, 108, 110, 79, 113, 224, 232, 178, 185, 112, 104,
    218, 246, 97, 228, 251, 34, 242, 193, 238, 210, 144, 12, 191, 179, 162, 241,
    81, 51, 145, 235, 249, 14, 239, 107, 49, 192, 214, 31, 181, 199, 106, 157,
    184, 84, 204, 176, 115, 121, 50, 45, 127, 4, 150, 254, 138, 236, 205, 93,
    222, 114, 67, 29, 24, 72, 243, 141, 128, 195, 78, 66, 215, 61, 156, 180,
];

/// Permutation lookup with wrap.
fn perm(i: i32) -> i32 {
    PERM[(i & 255) as usize] as i32
}

/// Perlin fade curve.
fn fade(t: f32) -> f32 {
    t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
}

/// Gradient table (16 directions).
const GX: [f32; 16] = [1.0, -1.0, 1.0, -1.0, 1.0, -1.0, 1.0, -1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, -1.0, 0.0];
const GY: [f32; 16] = [1.0, 1.0, -1.0, -1.0, 0.0, 0.0, 0.0, 0.0, 1.0, -1.0, 1.0, -1.0, 0.0, 1.0, 0.0, -1.0];

/// Gradient dot product.
fn grad(hash: i32, x: f32, y: f32) -> f32 {
    let h = (hash & 15) as usize;
    GX[h] * x + GY[h] * y
}

/// Improved Perlin noise 2D, roughly [-1, 1].
pub fn perlin2(x: f32, y: f32) -> f32 {
    let fx = x.floor();
    let fy = y.floor();
    let xi = (fx as i32) & 255;
    let yi = (fy as i32) & 255;
    let xf = x - fx;
    let yf = y - fy;
    let u = fade(xf);
    let v = fade(yf);
    let aa = perm(perm(xi) + yi);
    let ab = perm(perm(xi) + yi + 1);
    let ba = perm(perm((xi + 1) & 255) + yi);
    let bb = perm(perm((xi + 1) & 255) + yi + 1);
    lerp(
        lerp(grad(aa, xf, yf), grad(ba, xf - 1.0, yf), u),
        lerp(grad(ab, xf, yf - 1.0), grad(bb, xf - 1.0, yf - 1.0), u),
        v,
    )
}

/// 3D noise from two offset 2D slices, roughly [-1, 1].
pub fn noise3(x: f32, y: f32, z: f32) -> f32 {
    let (zf, t) = noise3_z(z);
    lerp(noise3_slice(x, y, zf), noise3_slice(x, y, zf + 1.0), t)
}

/// Slice index `zf` and blend `t` of `noise3` at `z` (same for all points).
#[inline]
pub fn noise3_z(z: f32) -> (f32, f32) {
    let zf = z.floor();
    (zf, fade(z - zf))
}

/// The 2D slice of `noise3` at slice index `zf`.
#[inline]
pub fn noise3_slice(x: f32, y: f32, zf: f32) -> f32 {
    perlin2(x + zf * 17.31, y + zf * 31.17)
}

/// `noise3` from its two slices and the blend `t`.
#[inline]
pub fn noise3_mix(a: f32, b: f32, t: f32) -> f32 {
    lerp(a, b, t)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The full scan over every slot of the window (the formulation before
    /// the early exit), as the reference for `sparkle`.
    fn sparkle_full_scan(params: &[f32; TEXTURE_PARAM_COUNT], seed: u32, beat_time: f32) -> f32 {
        let density = params[sparkle_param::DENSITY].clamp(0.0, 1.0);
        if density <= 0.0 {
            return 0.0;
        }
        let decay = sparkle_decay_beats(params[sparkle_param::DECAY]);
        let slot_len = 1.0 / SPARKLE_SLOTS_PER_BEAT;
        let now = (beat_time * SPARKLE_SLOTS_PER_BEAT).floor() as i64;
        let back = (decay * SPARKLE_SLOTS_PER_BEAT).ceil() as i64 + 1;
        let mut level = 0.0f32;
        for k in (now - back)..=now {
            let ku = k as i32 as u32;
            if hash01(seed, ku.wrapping_mul(2).wrapping_add(11)) >= density {
                continue;
            }
            let t0 = (k as f32 + hash01(seed, ku.wrapping_mul(2).wrapping_add(12))) * slot_len;
            let age = beat_time - t0;
            if age < 0.0 || age >= decay {
                continue;
            }
            let f = 1.0 - age / decay;
            level = level.max(f * f);
        }
        level
    }

    /// The early-exit scan gives the full scan's value bit for bit.
    #[test]
    fn sparkle_equals_full_scan() {
        let mut params = [0.0f32; TEXTURE_PARAM_COUNT];
        let mut checked = 0;
        for (d, &density) in [0.05f32, 0.3, 0.5, 0.9, 1.0].iter().enumerate() {
            for &decay in &[0.0f32, 0.1, 0.5, 1.0] {
                params[sparkle_param::DENSITY] = density;
                params[sparkle_param::DECAY] = decay;
                for seed in 0..200u32 {
                    let seed = seed.wrapping_mul(0x9e37_79b9) ^ d as u32;
                    for step in -40..400 {
                        let beat = step as f32 * 0.0173 + seed as f32 * 1e-9;
                        assert_eq!(sparkle(&params, seed, beat).to_bits(), sparkle_full_scan(&params, seed, beat).to_bits(), "density {density}, decay {decay}, seed {seed}, beat {beat}");
                        checked += 1;
                    }
                    // Large clocks (f32 slot times round) and odd values.
                    for &beat in &[1.0e5f32 + seed as f32 * 0.37, 3.0e6, -7.25, f32::NAN, f32::INFINITY] {
                        assert_eq!(sparkle(&params, seed, beat).to_bits(), sparkle_full_scan(&params, seed, beat).to_bits(), "seed {seed}, beat {beat}");
                    }
                }
            }
        }
        assert!(checked > 100_000);
    }
}
