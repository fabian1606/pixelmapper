// ── Motion ───────────────────────────────────────
//
// The motion layer of an effect (effect-editor plan §3.3, step 2): a mask
// 0–1 per sample that decides where and when the programmed value is
// visible. No segments = 1 everywhere; otherwise the active content
// segments are composited bottom → top (timeline rows, `blend.rs`) starting
// from 0 and Intersect / Subtract segments mask that result in any row, so
// outside every segment it is 0 (gap = no light). With only `Add` segments
// this is their sum clamped to 0–1.
//
// Segment value: `q` = eased progress inside the segment window, `s` = the
// sample's spatial position (distribution.rs), `phase = q × span − s`, the
// envelope over `frac(phase)`, `strength × envelope`.
//   travel / expand: span = repeat + 1 and phases outside 0..repeat give
//     0, so every sample (s 0–1) sees `repeat` full passes inside the
//     segment (the front enters at the origin and leaves at the target);
//   rotate / pattern: span = repeat and the envelope is cyclic (one turn,
//     or one round through the ranks, per repeat). Pattern: s = folded
//     rank / rank count (ranks resolved and folded in the host, per fixture
//     or per head); samples without a rank stay dark. Rotate (v7): `arms`
//     beams (phase × arms) and `twist` (s + twist × distance: a spiral);
//   pulse (v7): no space (s = 0 everywhere), the envelope runs cyclically
//     `repeat` times over the raw (uneased) segment progress.
//
// Pass (Fill / Clear), the easing curve and expand with several origins
// live in `motion_front.rs`.
//
// `front: spot` (Phase 5): the band value is multiplied by a falloff
// across the motion with `width` (world units): travel = distance from
// the arrow line, rotate = distance from the orbit ring (an orbiting spot).
// Full inside half the half-width, smooth to 0 at width / 2.

use std::collections::HashMap;

use crate::blend::ElementBlend;
use crate::distribution::{Distribution, Mode};
use crate::motion_front::{Pass, RandomOrigins, Sequence};
use crate::timing::window;
use crate::view::{FacePoints, ViewFace};

/// Orbit radius of a rotate spot without radius and direction length.
pub const DEFAULT_ORBIT_RADIUS: f32 = 0.25;

// ── Wire enums ───────────────────────────────────

/// How the sample's spatial position is measured.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MotionKind {
    /// Linear origin → target.
    #[default]
    Travel,
    /// Radial from the origin, `radius` = 1.
    Expand,
    /// Conical around the origin (one turn per repeat).
    Rotate,
    /// Order by folded ranks (cyclic; fixtures without a rank stay dark).
    Pattern,
    /// All samples at once, no space: the envelope cycles `repeat` times.
    Pulse,
}

impl MotionKind {
    /// Wire id → kind (0 travel, 1 expand, 2 rotate, 3 pattern, 4 pulse).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => MotionKind::Expand,
            2 => MotionKind::Rotate,
            3 => MotionKind::Pattern,
            4 => MotionKind::Pulse,
            _ => MotionKind::Travel,
        }
    }
}

/// Shape of the moving light (`spot` = band × falloff across the motion with `width`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Front {
    #[default]
    Band,
    Ring,
    Spot,
}

impl Front {
    /// Wire id → front (0 band, 1 ring, 2 spot).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => Front::Ring,
            2 => Front::Spot,
            _ => Front::Band,
        }
    }
}

/// Easing of a segment's local progress.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Easing {
    #[default]
    Linear,
    EaseIn,
    EaseOut,
    EaseInOut,
}

impl Easing {
    /// Wire id → easing (0 linear, 1 ease-in, 2 ease-out, 3 ease-in-out).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => Easing::EaseIn,
            2 => Easing::EaseOut,
            3 => Easing::EaseInOut,
            _ => Easing::Linear,
        }
    }

    /// Applies the easing to `t` ∈ [0, 1] (quadratic curves).
    pub fn apply(self, t: f32) -> f32 {
        let t = t.clamp(0.0, 1.0);
        match self {
            Easing::Linear => t,
            Easing::EaseIn => t * t,
            Easing::EaseOut => 1.0 - (1.0 - t) * (1.0 - t),
            Easing::EaseInOut => {
                if t < 0.5 { 2.0 * t * t } else { 1.0 - 2.0 * (1.0 - t) * (1.0 - t) }
            }
        }
    }
}

// ── Envelope ─────────────────────────────────────

/// What one sample experiences while the front passes. The four parts are
/// relative weights, normalized to one pass.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Envelope {
    pub attack: f32,
    pub hold: f32,
    pub release: f32,
    pub gap: f32,
    /// Passes inside the segment (≥ 1).
    pub repeat: u32,
}

impl Default for Envelope {
    fn default() -> Self {
        Self { attack: 0.0, hold: 1.0, release: 0.0, gap: 0.0, repeat: 1 }
    }
}

impl Envelope {
    /// Level 0–1 at `x` ∈ [0, 1) of one pass: linear attack, hold, linear
    /// release, then the gap (0). All weights 0 → hold for the whole pass.
    #[inline]
    pub fn level(&self, x: f32) -> f32 {
        let (a, h, r, g) = (self.attack.max(0.0), self.hold.max(0.0), self.release.max(0.0), self.gap.max(0.0));
        let sum = a + h + r + g;
        if !(sum > 0.0) {
            return 1.0;
        }
        let x = x.clamp(0.0, 1.0) * sum;
        if x < a {
            x / a
        } else if x < a + h {
            1.0
        } else if x < a + h + r {
            1.0 - (x - a - h) / r
        } else {
            0.0
        }
    }
}

// ── Segment ──────────────────────────────────────

/// One movement section on the motion layer (decoded from packet 0x17).
#[derive(Debug, Clone, PartialEq)]
pub struct Segment {
    /// Window on the motion progress.
    pub start: f32,
    pub end: f32,
    /// View face the segment computes in: origin, target and ranks are in
    /// its canvas coordinates, samples read their (u, v) in this face.
    pub view: ViewFace,
    /// How the segment combines with the segments in the rows below it.
    pub blend: ElementBlend,
    /// Timeline row (0 = top). `parse_effects_bin` sorts the segments
    /// bottom → top (highest row first), the order `mask` composites in.
    pub row: u16,
    pub kind: MotionKind,
    pub front: Front,
    pub origin: (f32, f32),
    pub target: (f32, f32),
    pub radius: f32,
    /// Spot width in world units (0 = no spot; only with `front: spot`).
    pub width: f32,
    pub envelope: Envelope,
    pub easing: Easing,
    /// 0–1.
    pub strength: f32,
    /// Spatial measure derived from kind/origin/target/radius/ranks.
    pub distribution: Distribution,
    /// Pattern ranks per head, by fixture index then head index (−1 = none);
    /// they win over the fixture rank of `distribution` (units head / space).
    pub head_ranks: Vec<Vec<i32>>,
    /// What the front leaves behind (v7; travel, expand, rotate).
    pub pass: Pass,
    /// Rotate: evenly spaced beams (≥ 1; v7, Through only).
    pub arms: u32,
    /// Rotate: turns added per world unit of distance from the origin (v7, Through only).
    pub twist: f32,
    /// Expand: origins after `origin` (handles mode, v7).
    pub origins: Vec<(f32, f32)>,
    /// Expand: how `origin` + `origins` fire (v7).
    pub sequence: Sequence,
    /// Expand: random origins instead of `origin` + `origins` (v7).
    pub random: Option<RandomOrigins>,
    /// Front position over the segment's time (LUT at i / (n − 1)); empty = `easing` (v7).
    pub curve: Vec<f32>,
}

impl Segment {
    /// Builds the spatial measure of a segment (ranks by fixture index).
    /// `rank_count` 0 = derived from the ranks (max + 1).
    pub fn distribution_for(kind: MotionKind, origin: (f32, f32), target: (f32, f32), radius: f32, ranks: Vec<i32>, rank_count: u32) -> Distribution {
        match kind {
            MotionKind::Travel => Distribution { mode: Mode::Linear, origin, end: target, ..Default::default() },
            // Radial: the handle length is the radius (s = 1 at the radius).
            MotionKind::Expand => Distribution { mode: Mode::Radial, origin, end: (origin.0 + radius.max(1e-4), origin.1), ..Default::default() },
            // Conical: angle measured from the target direction (or +x).
            MotionKind::Rotate => {
                let end = if (target.0 - origin.0).abs() + (target.1 - origin.1).abs() > 1e-6 { target } else { (origin.0 + 1.0, origin.1) };
                Distribution { mode: Mode::Conical, origin, end, ..Default::default() }
            }
            // No space: every sample at s = 0.
            MotionKind::Pulse => Distribution::default(),
            MotionKind::Pattern => {
                let derived = ranks.iter().copied().max().map(|m| (m + 1).max(0) as u32).unwrap_or(0);
                let rank_count = rank_count.max(derived);
                Distribution { mode: Mode::Order, origin, end: target, ranks, rank_count, ..Default::default() }
            }
        }
    }

    /// Pattern rank of a sample: its head rank, else its fixture rank (−1 = none).
    pub fn pattern_rank(&self, fixture: usize, head: usize) -> i32 {
        match self.head_ranks.get(fixture).and_then(|h| h.get(head)) {
            Some(&r) if r >= 0 => r,
            _ => self.distribution.fixture_rank(fixture),
        }
    }

    /// Spatial position `s` of a sample (`None` = not part of the motion:
    /// a pattern sample without a rank).
    pub fn spatial(&self, x: f32, y: f32, fixture: usize, head: usize, perms: &mut HashMap<usize, Vec<u32>>) -> Option<f32> {
        if self.kind == MotionKind::Pattern {
            let rank = self.pattern_rank(fixture, head);
            let count = self.distribution.rank_count;
            if rank < 0 || count == 0 {
                return None;
            }
            return Some(rank as f32 / count as f32);
        }
        if self.kind == MotionKind::Pulse {
            return Some(0.0);
        }
        let s = self.distribution.sample(x, y, fixture, 0, 1, perms).spatial;
        // Twist: the beams bend with the distance from the center (a spiral).
        if self.kind == MotionKind::Rotate && self.pass == Pass::Through && self.twist != 0.0 {
            let r = ((x - self.origin.0).powi(2) + (y - self.origin.1).powi(2)).sqrt();
            let t = s + self.twist * r;
            return Some(t - t.floor());
        }
        Some(s)
    }

    /// Value of the sample at (x, y) at motion progress `p`: strength ×
    /// level × spot falloff (0 outside the window or without a rank).
    pub fn sample(&self, p: f32, x: f32, y: f32, fixture: usize, head: usize, perms: &mut HashMap<usize, Vec<u32>>) -> f32 {
        if self.has_many_origins() {
            return self.expand_many(p, x, y);
        }
        match self.spatial(x, y, fixture, head, perms) {
            Some(s) => {
                let v = self.value(p, s);
                if v > 0.0 { v * self.spot_falloff(x, y) } else { 0.0 }
            }
            None => 0.0,
        }
    }

    /// True when the segment is a spot (travel or rotate with a width).
    pub fn is_spot(&self) -> bool {
        self.front == Front::Spot && self.width > 0.0 && matches!(self.kind, MotionKind::Travel | MotionKind::Rotate)
    }

    /// Orbit radius of a rotate spot: `radius`, else the direction length,
    /// else `DEFAULT_ORBIT_RADIUS`.
    pub fn orbit_radius(&self) -> f32 {
        if self.radius > 0.0 {
            return self.radius;
        }
        let len = ((self.target.0 - self.origin.0).powi(2) + (self.target.1 - self.origin.1).powi(2)).sqrt();
        if len > 1e-6 { len } else { DEFAULT_ORBIT_RADIUS }
    }

    /// Spot falloff 0–1 of a sample (1 when the segment is no spot).
    pub fn spot_falloff(&self, x: f32, y: f32) -> f32 {
        if !self.is_spot() {
            return 1.0;
        }
        let (px, py) = (x - self.origin.0, y - self.origin.1);
        let d = match self.kind {
            MotionKind::Rotate => ((px * px + py * py).sqrt() - self.orbit_radius()).abs(),
            _ => {
                // Perpendicular distance from the arrow line.
                let (ex, ey) = (self.target.0 - self.origin.0, self.target.1 - self.origin.1);
                let len = (ex * ex + ey * ey).sqrt();
                if len < 1e-6 { (px * px + py * py).sqrt() } else { (px * ey - py * ex).abs() / len }
            }
        };
        let half = self.width * 0.5;
        1.0 - smoothstep(half * 0.5, half, d)
    }

    /// Value `strength × envelope` at motion progress `p` for spatial `s`
    /// (0 outside the segment window).
    pub fn value(&self, p: f32, s: f32) -> f32 {
        let Some(prog) = self.progress(p) else { return 0.0 };
        self.value_at(prog, s)
    }

    /// Local and eased progress at motion progress `p` (`None` outside the
    /// window); the per-frame half of `value`.
    pub fn progress(&self, p: f32) -> Option<SegmentProgress> {
        window(self.start, self.end, p).map(|local| SegmentProgress { local, q: self.ease(local) })
    }

    /// `value` for a frame's segment progress (the per-sample half).
    #[inline]
    pub fn value_at(&self, prog: SegmentProgress, s: f32) -> f32 {
        let SegmentProgress { local, q } = prog;
        let repeat = self.envelope.repeat.max(1) as f32;
        let level = match self.kind {
            // No easing: the envelope cycles `repeat` times over the segment.
            MotionKind::Pulse => {
                let phase = local * repeat;
                self.envelope.level(phase - phase.floor())
            }
            _ if self.fills() => self.pass_level(q, s),
            MotionKind::Rotate | MotionKind::Pattern => {
                // Cyclic: a turning front (or a round through the ranks);
                // rotate arms divide each turn into evenly spaced beams.
                let arms = if self.kind == MotionKind::Rotate { self.arms.max(1) as f32 } else { 1.0 };
                let phase = (q * repeat - s) * arms;
                self.envelope.level(phase - phase.floor())
            }
            _ => self.through_level(q, s, repeat),
        };
        self.strength.clamp(0.0, 1.0) * level
    }
}

/// Progress of an active segment in one frame (`Segment::progress`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SegmentProgress {
    /// Raw local progress 0–1 inside the segment window (pulse).
    pub local: f32,
    /// Front position: `local` through the easing curve / enum.
    pub q: f32,
}

// ── Compositing ──────────────────────────────────

/// Running composite of the segment values of one sample (see `mask`).
#[derive(Debug, Clone, Copy)]
pub struct MaskStack {
    content: Option<f32>,
    masks: f32,
    intersects: bool,
}

impl Default for MaskStack {
    fn default() -> Self {
        Self { content: None, masks: 1.0, intersects: false }
    }
}

impl MaskStack {
    /// Adds the value `v` of an active segment with blend `blend`.
    #[inline]
    pub fn add(&mut self, blend: ElementBlend, v: f32) {
        match blend {
            ElementBlend::Multiply => {
                self.masks *= v.clamp(0.0, 1.0);
                self.intersects = true;
            }
            ElementBlend::Subtract => self.masks *= 1.0 - v.clamp(0.0, 1.0),
            mode => self.content = Some(mode.apply(self.content.unwrap_or(0.0), v)),
        }
    }

    /// The mask 0–1. Without content an Intersect segment shows its own
    /// shape; a lone Subtract cuts out of nothing (dark).
    #[inline]
    pub fn finish(self) -> f32 {
        let base = self.content.unwrap_or(if self.intersects { 1.0 } else { 0.0 });
        (base * self.masks).clamp(0.0, 1.0)
    }
}

/// Mask 0–1 of a sample (fixture, head) at motion progress `p`: 1 without
/// segments, else the segments active at `p`: content segments (Add,
/// Union = Max, Darken = Min, Override) composited in slice order
/// (bottom → top) starting from 0, then multiplied by every Intersect
/// (Multiply) segment and by `1 − v` of every Subtract segment, whatever
/// their row (0 in gaps).
/// Each segment reads the sample's position in its own view face from
/// `points` (segments in different faces blend like any others). A sample
/// a segment does not reach (pattern without rank) has the value 0 there,
/// so a `Multiply` segment darkens it.
pub fn mask(segments: &[Segment], p: f32, points: &FacePoints, fixture: usize, head: usize, perms: &mut HashMap<usize, Vec<u32>>) -> f32 {
    if segments.is_empty() {
        return 1.0;
    }
    // Content (Add / Union / Darken / Override, in row order) and the masks
    // (Intersect = Multiply, Subtract) are kept apart: a mask applies to all
    // content running at the same time, whatever row it lies in.
    let mut stack = MaskStack::default();
    for seg in segments {
        if window(seg.start, seg.end, p).is_none() {
            continue; // inactive elements are transparent
        }
        let (x, y) = points.get(seg.view);
        let v = seg.sample(p, x, y, fixture, head, perms);
        stack.add(seg.blend, v);
    }
    stack.finish()
}

/// Hermite smoothstep of `x` between `e0` and `e1` (step at e0 when equal).
pub fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    if !(e1 > e0) {
        return if x < e0 { 0.0 } else { 1.0 };
    }
    let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}
