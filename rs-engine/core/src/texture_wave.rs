// ── Texture wave ─────────────────────────────────
//
// The strobe texture (UI name "Wave", effects packet 0x17 v8): a periodic
// level with a base phase `p` (beats / period, or ms × Hz in time mode), a
// per-sample offset and a shape.
//   offset none      → x = p (every head in sync)
//          random    → x = p + scatter × hash01(seed, 3) (the strobe before v8)
//          alternate → x = p + the unit's phase (0 without a unit)
//          direction → x = p − (sample − from) · dir / len: the lines travel
//                      toward the arrow tip, one arrow length = one wavelength
//   shape   hard → 1 while f < flash, else 0 (the strobe before v8)
//           soft → 0.5 + 0.5 cos(2π f)
//           pump → (1 − f)^PUMP_EXPONENT
// with f = x − floor(x). The arrow helper `arrow_axis` is shared with the
// noise texture (patch size and drift direction).

use crate::texture::{hash01, strobe_param, Sample, DEFAULT_STROBE_BEATS, DEFAULT_STROBE_HZ, TEXTURE_PARAM_COUNT};

/// Exponent of the pump shape (fast attack, long decay).
pub const PUMP_EXPONENT: f32 = 2.2;
/// Shortest arrow length (avoids a division by zero).
pub const MIN_ARROW_LEN: f32 = 0.01;

// ── Wire enums ───────────────────────────────────

/// Shape of the wave over one period.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WaveShape {
    /// On / off (the strobe).
    #[default]
    Hard,
    /// Cosine.
    Soft,
    /// Decaying pulse.
    Pump,
}

impl WaveShape {
    /// Wire id → shape (0 hard, 1 soft, 2 pump; unknown = hard).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => WaveShape::Soft,
            2 => WaveShape::Pump,
            _ => WaveShape::Hard,
        }
    }
}

/// Per-sample phase offset of the wave.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WaveOffset {
    /// Every sample in sync.
    #[default]
    None,
    /// Random per sample, scaled by `scatter`.
    Random,
    /// The unit's phase from the unit table.
    Alternate,
    /// Along the arrow (travelling lines).
    Direction,
}

impl WaveOffset {
    /// Wire id → offset (0 none, 1 random, 2 alternate, 3 direction;
    /// unknown = none).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => WaveOffset::Random,
            2 => WaveOffset::Alternate,
            3 => WaveOffset::Direction,
            _ => WaveOffset::None,
        }
    }
}

// ── Arrow ────────────────────────────────────────

/// Direction and length of an arrow `(fromX, fromY, toX, toY)`:
/// `(dir x, dir y, len)` with `len = max(|to − from|, MIN_ARROW_LEN)` and
/// `dir = (to − from) / len`.
pub fn arrow_axis(arrow: (f32, f32, f32, f32)) -> (f32, f32, f32) {
    let (dx, dy) = (arrow.2 - arrow.0, arrow.3 - arrow.1);
    let len = dx.hypot(dy).max(MIN_ARROW_LEN);
    (dx / len, dy / len, len)
}

/// Offset of point `(x, y)` along an arrow in arrow lengths (0 at its tail,
/// 1 at its tip).
pub fn along_arrow(arrow: (f32, f32, f32, f32), x: f32, y: f32) -> f32 {
    let (dx, dy, len) = arrow_axis(arrow);
    ((x - arrow.0) * dx + (y - arrow.1) * dy) / len
}

// ── Wave ─────────────────────────────────────────

/// Base phase of the wave: beats / period (beat mode) or ms × Hz (time mode).
pub fn base_phase(params: &[f32; TEXTURE_PARAM_COUNT], beat_time: f32, time_ms: f32, time_mode: bool) -> f32 {
    let rate = params[strobe_param::RATE];
    if time_mode {
        let hz = if rate > 0.0 { rate } else { DEFAULT_STROBE_HZ };
        time_ms / 1000.0 * hz
    } else {
        let period = if rate > 0.0 { rate } else { DEFAULT_STROBE_BEATS };
        beat_time / period
    }
}

/// Level 0–1 of a shape at the fractional phase `f` ∈ [0, 1).
pub fn shape_level(shape: WaveShape, f: f32, flash: f32) -> f32 {
    match shape {
        WaveShape::Hard => {
            if f < flash { 1.0 } else { 0.0 }
        }
        WaveShape::Soft => 0.5 + 0.5 * (std::f32::consts::TAU * f).cos(),
        WaveShape::Pump => (1.0 - f).max(0.0).powf(PUMP_EXPONENT),
    }
}

/// Wave value 0–1 of a sample (see the module header). `arrow` is only read
/// by the `Direction` offset (no arrow = no offset).
#[allow(clippy::too_many_arguments)]
pub fn wave(
    params: &[f32; TEXTURE_PARAM_COUNT],
    shape: WaveShape,
    offset: WaveOffset,
    arrow: Option<(f32, f32, f32, f32)>,
    s: &Sample,
    beat_time: f32,
    time_ms: f32,
    time_mode: bool,
) -> f32 {
    let p = base_phase(params, beat_time, time_ms, time_mode);
    let x = match offset {
        WaveOffset::None => p,
        WaveOffset::Random => p + params[strobe_param::SCATTER].clamp(0.0, 1.0) * hash01(s.seed, 3),
        WaveOffset::Alternate => p + s.phase,
        WaveOffset::Direction => p - arrow.map(|a| along_arrow(a, s.x, s.y)).unwrap_or(0.0),
    };
    let flash = params[strobe_param::FLASH].clamp(0.0, 1.0);
    shape_level(shape, x - x.floor(), flash)
}
