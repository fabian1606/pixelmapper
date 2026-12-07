// ── Motion front ─────────────────────────────────
//
// Extensions of a motion segment (packet 0x17 v7, ABI 11) that change how
// its front moves and what it leaves behind:
//
//   Pass (travel, expand, rotate): `Through` = the envelope passes and
//     the sample goes dark again (the behaviour before v7); `Fill` = a
//     sample turns on when the front reaches it and stays on until the
//     segment ends (dark at local progress 0, all lit at 1; the edge
//     softness is the envelope's attack share, hold / release / gap /
//     repeat do not apply); `Clear` = the inverse (all lit at 0, the front
//     switches samples off). Rotate with Fill / Clear is one non-cyclic
//     turn starting at the segment's direction.
//   Easing curve: a LUT of the front position over the segment's time
//     (not monotonic: hold, ping-pong and steps are possible); empty = the
//     `Easing` enum.
//   Expand with several origins: `origin` plus `origins` (handles mode,
//     fired together or one after another in overlapping time slots), or
//     `count` origins re-drawn per pass at seeded random positions inside
//     the selection's bounds (random mode, staggered so drops overlap).
//     The per-origin values combine with max (Clear inverts the combined
//     fill).

use crate::motion::{smoothstep, MotionKind, Segment};
use crate::timing::window;

// ── Wire enums ───────────────────────────────────

/// What the front leaves behind (wire id 0 through, 1 fill, 2 clear).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Pass {
    /// The envelope passes; the sample is dark again afterwards (pre-v7).
    #[default]
    Through,
    /// Samples stay lit once the front reached them.
    Fill,
    /// All lit at the start; the front switches samples off.
    Clear,
}

impl Pass {
    /// Wire id → pass (unknown = through).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => Pass::Fill,
            2 => Pass::Clear,
            _ => Pass::Through,
        }
    }
}

/// How several expand origins fire (wire id 0 together, 1 one after another).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Sequence {
    #[default]
    Together,
    /// Each origin gets its own overlapping time slot, in creation order.
    Chain,
}

impl Sequence {
    /// Wire id → sequence (unknown = together).
    pub fn from_id(id: u8) -> Self {
        if id == 1 { Sequence::Chain } else { Sequence::Together }
    }
}

/// Random expand origins: `count` per pass at seeded positions in `bounds`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RandomOrigins {
    /// Origins at once (1–5).
    pub count: u32,
    pub seed: u32,
    /// (min x, min y, max x, max y) of the selection in the segment's face.
    pub bounds: (f32, f32, f32, f32),
}

/// Most random origins at once.
pub const MAX_RANDOM_ORIGINS: u32 = 5;
/// Most beams of a rotate.
pub const MAX_ARMS: u32 = 8;

/// Hash of (seed, a, b) → [0, 1) (murmur3 finalizer; stable across hosts).
pub fn hash01(seed: u32, a: u32, b: u32) -> f32 {
    let mut h = seed ^ a.wrapping_mul(0x9e37_79b1) ^ b.wrapping_mul(0x85eb_ca77);
    h ^= h >> 16;
    h = h.wrapping_mul(0x7feb_352d);
    h ^= h >> 15;
    h = h.wrapping_mul(0x846c_a68b);
    h ^= h >> 16;
    (h >> 8) as f32 / (1u32 << 24) as f32
}

impl RandomOrigins {
    /// Origin `j` of pass `pass` (deterministic from the seed).
    pub fn origin(&self, pass: i32, j: u32) -> (f32, f32) {
        let (x0, y0, x1, y1) = self.bounds;
        let p = pass as u32;
        (x0 + hash01(self.seed, p, 2 * j) * (x1 - x0), y0 + hash01(self.seed, p, 2 * j + 1) * (y1 - y0))
    }
}

// ── Curves ───────────────────────────────────────

/// Value of a LUT sampled at i / (n − 1) at `t` ∈ [0, 1] (linear between
/// entries). Fewer than two entries: `t` unchanged.
pub fn curve_at(lut: &[f32], t: f32) -> f32 {
    if lut.len() < 2 {
        return t;
    }
    let t = t.clamp(0.0, 1.0) * (lut.len() - 1) as f32;
    let i = (t.floor() as usize).min(lut.len() - 2);
    let f = t - i as f32;
    lut[i] + (lut[i + 1] - lut[i]) * f
}

/// Fill level of a sample at spatial `s` (clamped to 0–1) with the front at
/// `q` and an edge of width `w` (0 = hard): 0 at q = 0, 1 everywhere at q = 1.
#[inline]
pub fn fill_level(q: f32, s: f32, w: f32) -> f32 {
    let s = s.clamp(0.0, 1.0);
    if q >= 1.0 {
        return 1.0;
    }
    if q <= 0.0 {
        return 0.0;
    }
    let f = q * (1.0 + w);
    if w <= 0.0 {
        return if s < f { 1.0 } else { 0.0 };
    }
    1.0 - smoothstep(f - w, f, s)
}

// ── Segment extensions ───────────────────────────

impl Segment {
    /// Front position 0–1 at local progress `local`: the easing curve when
    /// set, else the easing enum.
    #[inline]
    pub fn ease(&self, local: f32) -> f32 {
        if self.curve.len() >= 2 { curve_at(&self.curve, local) } else { self.easing.apply(local) }
    }

    /// Edge softness of Fill / Clear: the envelope's attack share (0–1).
    pub fn edge(&self) -> f32 {
        let e = &self.envelope;
        let (a, h, r, g) = (e.attack.max(0.0), e.hold.max(0.0), e.release.max(0.0), e.gap.max(0.0));
        let sum = a + h + r + g;
        if sum > 0.0 { a / sum } else { 0.0 }
    }

    /// True when Fill / Clear applies (travel, expand, rotate).
    #[inline]
    pub fn fills(&self) -> bool {
        self.pass != Pass::Through && matches!(self.kind, MotionKind::Travel | MotionKind::Expand | MotionKind::Rotate)
    }

    /// Level 0–1 of Fill (or the inverse for Clear) at front `q`, spatial `s`.
    #[inline]
    pub fn pass_level(&self, q: f32, s: f32) -> f32 {
        let fill = fill_level(q, s, self.edge());
        if self.pass == Pass::Clear { 1.0 - fill } else { fill }
    }

    /// True when an expand uses several or random origins (`expand_many`).
    pub fn has_many_origins(&self) -> bool {
        self.kind == MotionKind::Expand && (self.random.is_some() || !self.origins.is_empty())
    }

    /// Value `strength × level` of an expand with several or random origins
    /// at motion progress `p` for the sample at (x, y) (0 outside the window).
    pub fn expand_many(&self, p: f32, x: f32, y: f32) -> f32 {
        let Some(local) = window(self.start, self.end, p) else { return 0.0 };
        self.expand_many_at(local, x, y)
    }

    /// `expand_many` at local progress `local` inside the window (the
    /// per-sample half; the effects cache passes the frame's progress).
    pub fn expand_many_at(&self, local: f32, x: f32, y: f32) -> f32 {
        let radius = self.radius.max(1e-4);
        let s_of = |o: (f32, f32)| ((x - o.0).powi(2) + (y - o.1).powi(2)).sqrt() / radius;
        let fills = self.pass != Pass::Through;
        let edge = self.edge();
        let mut best = 0.0f32;
        if let Some(random) = &self.random {
            // Drops: origin j runs one pass per cycle, offset by j / count,
            // fading out over its pass so overlapping drops stay apart.
            let k = random.count.clamp(1, MAX_RANDOM_ORIGINS);
            let repeat = self.envelope.repeat.max(1) as f32;
            for j in 0..k {
                let phase = local * repeat + j as f32 / k as f32;
                let pass = phase.floor();
                let u = phase - pass;
                let q = self.ease(u);
                let s = s_of(random.origin(pass as i32, j));
                let level = if fills { fill_level(q, s, edge) } else { self.through_level(q, s, 1.0) };
                best = best.max(level * (1.0 - u));
            }
        } else {
            let n = 1 + self.origins.len();
            let q = self.ease(local);
            // One after another: slot width 2 / (n + 1), origin j starts at j / (n + 1).
            let slot = 2.0 / (n as f32 + 1.0);
            let origins = std::iter::once(self.origin).chain(self.origins.iter().copied());
            for (j, o) in origins.enumerate() {
                let qj = if self.sequence == Sequence::Chain && n > 1 { ((q - j as f32 / (n as f32 + 1.0)) / slot).clamp(0.0, 1.0) } else { q };
                let s = s_of(o);
                let level = if fills { fill_level(qj, s, edge) } else { self.through_level(qj, s, self.envelope.repeat.max(1) as f32) };
                best = best.max(level);
            }
        }
        let level = if self.pass == Pass::Clear { 1.0 - best } else { best };
        self.strength.clamp(0.0, 1.0) * level
    }

    /// Travel / expand Through level: `repeat` full passes over s 0–1
    /// (phase = q × (repeat + 1) − s, dark outside 0..repeat).
    #[inline]
    pub fn through_level(&self, q: f32, s: f32, repeat: f32) -> f32 {
        let phase = q * (repeat + 1.0) - s;
        if phase < 0.0 || phase >= repeat { 0.0 } else { self.envelope.level(phase - phase.floor()) }
    }
}
