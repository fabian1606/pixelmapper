//! Instance data of the instanced shape pass (`gpu.rs`): one instance per
//! light (classic head, kind emitter) and per classic border ring.
//!
//! Geometry is stored in WORLD pixels and is independent of the camera, so
//! it is built once per layout change; the vertex shader applies the camera.
//! Colours live in a parallel byte buffer: lights are rewritten every frame
//! for visible fixtures, rings when the selection state changes. Pure CPU
//! code, unit tested natively.

use crate::affine::{self, Mat2};
use crate::style::{self, RING_WIDTH_PX};
use crate::types::FixtureCanvasData;

/// f32 values per instance: centre (2), matrix (4), shape (kind, p0, p1, alpha).
pub const FLOATS_PER_INSTANCE: usize = 10;

/// Shape kinds (`shape.x` in the shader).
pub const SHAPE_FILL_ELLIPSE: f32 = 0.0;
/// Border ring: stroked circle of radius `p0 + 2 px` in the matrix frame.
pub const SHAPE_RING_CIRCLE: f32 = 1.0;
/// Border ring: stroked rounded rect ±p0 × ±p1 (corner 4 px) in the matrix frame.
pub const SHAPE_RING_RRECT: f32 = 2.0;
/// Stroke segment A→B (centre = A, matrix = [B, bisector angles]), width
/// max(p0 world px, p1 screen px), round caps / joins.
pub const SHAPE_SEGMENT: f32 = 3.0;

/// Growable instance buffers (geometry + colours, same instance order).
#[derive(Default)]
pub struct InstanceBuffers {
    pub geom: Vec<f32>,
    pub colors: Vec<u8>,
}

impl InstanceBuffers {
    /// Number of instances.
    pub fn len(&self) -> usize {
        self.geom.len() / FLOATS_PER_INSTANCE
    }

    /// True without instances.
    pub fn is_empty(&self) -> bool {
        self.geom.is_empty()
    }

    /// Appends one instance (colour black until the first frame writes it).
    fn push(&mut self, center: (f32, f32), m: Mat2, shape: [f32; 4], color: [u8; 4]) {
        self.geom.extend_from_slice(&[center.0, center.1, m[0], m[1], m[2], m[3], shape[0], shape[1], shape[2], shape[3]]);
        self.colors.extend_from_slice(&color);
    }

    /// Overwrites the geometry of instance `i`.
    fn set(&mut self, i: usize, center: (f32, f32), m: Mat2, shape: [f32; 4]) {
        let o = i * FLOATS_PER_INSTANCE;
        self.geom[o..o + FLOATS_PER_INSTANCE]
            .copy_from_slice(&[center.0, center.1, m[0], m[1], m[2], m[3], shape[0], shape[1], shape[2], shape[3]]);
    }
}

/// Scales the columns of a matrix (local radii rx / ry).
fn scale_cols(m: &Mat2, sx: f32, sy: f32) -> Mat2 {
    [m[0] * sx, m[1] * sx, m[2] * sy, m[3] * sy]
}

/// Head dot radius of a multi-head fixture (local px): 80 % of the closest
/// beam spacing, at least 1.5.
pub fn multi_head_radius(f: &FixtureCanvasData) -> f32 {
    let (half_w, half_h) = f.half_size();
    let mut xs: Vec<f32> = f.beams.iter().map(|b| b.local_x).collect();
    let mut ys: Vec<f32> = f.beams.iter().map(|b| b.local_y).collect();
    xs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    ys.sort_by(|a, b| a.partial_cmp(b).unwrap());
    xs.dedup();
    ys.dedup();
    let min_dist_x = if xs.len() > 1 { xs[1] - xs[0] } else { 1.0 };
    let min_dist_y = if ys.len() > 1 { ys[1] - ys[0] } else { 1.0 };
    let slot_w = (half_w * 2.0) * min_dist_x;
    let slot_h = (half_h * 2.0) * min_dist_y;
    (f32::min(slot_w, slot_h) / 2.0 * 0.8).max(1.5)
}

/// Femtovg's sub-pixel stroke rule for the 2 px ring: its screen width is
/// `2 · average_scale(m)`; below 1 px it is drawn 1 px wide with alpha w².
fn ring_alpha_factor(m: &Mat2) -> f32 {
    // femtovg `Transform2D::average_scale` (row norms of [a, c] / [b, d]).
    let avg = ((m[0] * m[0] + m[2] * m[2]).sqrt() + (m[1] * m[1] + m[3] * m[3]).sqrt()) * 0.5;
    let w = RING_WIDTH_PX * avg;
    if w < 1.0 { let a = w.clamp(0.0, 1.0); a * a } else { 1.0 }
}

/// Ring colour bytes (undimmed) and its alpha multiplier (muted, sub-pixel
/// width, occlusion dimming), exactly as the femtovg ring paint.
pub fn ring_paint(f: &FixtureCanvasData, m: &Mat2) -> ([u8; 4], f32) {
    let c = style::border_color(f.selected, f.remote_selection_color, f.effect_role);
    let dim = if f.occluded && !style::outline_highlighted(f) { style::OCCLUDED_ALPHA } else { 1.0 };
    (style::color_bytes(c), style::base_alpha(f) * ring_alpha_factor(m) * dim)
}

/// What a fixture draws with the instanced pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LightLayout {
    /// No instances (SVG fixtures, kind fixtures without emitters).
    None,
    /// One ellipse head + circle ring.
    Single,
    /// One dot per beam + rounded-rect ring.
    Multi,
    /// Kind fixture: [body segments], emitter dots per beam, [outline segments].
    Kind,
}

/// Layout of a fixture's lights.
pub fn light_layout(f: &FixtureCanvasData) -> LightLayout {
    if f.is_kind() {
        if instanced_body(f).is_some() || f.beams.iter().any(|b| !b.emitters.is_empty()) { LightLayout::Kind } else { LightLayout::None }
    } else if f.svg.is_some() {
        LightLayout::None
    } else if f.beams.len() > 1 {
        LightLayout::Multi
    } else {
        LightLayout::Single
    }
}

/// Instance count of a fixture (lights + ring).
pub fn instance_count(f: &FixtureCanvasData) -> usize {
    match light_layout(f) {
        LightLayout::None => 0,
        LightLayout::Single => 2,
        LightLayout::Multi => f.beams.len() + 1,
        LightLayout::Kind => {
            let segs = instanced_body(f).map_or(0, |s| s.len());
            2 * segs + f.beams.iter().map(|b| b.emitters.len()).sum::<usize>()
        }
    }
}

/// One stroke segment of a strip body: end points and the joint bisector
/// normals (radians, pointing into the segment; `CAP` = round end cap).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Segment {
    pub a: [f32; 2],
    pub b: [f32; 2],
    pub angle_a: f32,
    pub angle_b: f32,
    /// Body width (world px) and stroke colour.
    pub width: f32,
    pub color: [u8; 4],
}

/// Angle marker of an open polyline end (round cap, no clipping).
pub const CAP: f32 = 100.0;

/// Default stroke of a polyline body (dark substrate).
const SUBSTRATE: [u8; 4] = [40, 40, 40, 220];

/// Segments of a kind body when it can be drawn instanced: every primitive
/// is a polyline that does not collapse to a point (those are drawn by
/// femtovg as a dot). None otherwise.
pub fn instanced_body(f: &FixtureCanvasData) -> Option<Vec<Segment>> {
    use crate::types::BodyPrimitive;
    if f.body.is_empty() { return None; }
    let mut out = Vec::new();
    for p in &f.body {
        let BodyPrimitive::Polyline { points, closed, width, style } = p else { return None };
        let first = points.first()?;
        if points.iter().all(|q| (q[0] - first[0]).abs() < 0.5 && (q[1] - first[1]).abs() < 0.5) { return None; }
        let color = style.stroke.unwrap_or(SUBSTRATE);
        polyline_segments(points, *closed, *width, color, &mut out);
    }
    Some(out)
}

/// Splits a polyline into segments with the bisectors of their joints, so
/// every point of the stroke belongs to exactly one segment (no double
/// blending of the translucent substrate at the joints).
fn polyline_segments(points: &[[f32; 2]], closed: bool, width: f32, color: [u8; 4], out: &mut Vec<Segment>) {
    // Drop repeated points (zero-length segments).
    let mut pts: Vec<[f32; 2]> = Vec::with_capacity(points.len());
    for q in points {
        if pts.last().is_none_or(|l: &[f32; 2]| (l[0] - q[0]).abs() > 1e-4 || (l[1] - q[1]).abs() > 1e-4) { pts.push(*q); }
    }
    if closed && pts.len() > 2 {
        let (f0, l) = (pts[0], pts[pts.len() - 1]);
        if (f0[0] - l[0]).abs() <= 1e-4 && (f0[1] - l[1]).abs() <= 1e-4 { pts.pop(); }
    }
    let n = pts.len();
    if n < 2 { return; }
    let seg_count = if closed && n > 2 { n } else { n - 1 };
    let dir = |i: usize| {
        let (p, q) = (pts[i % n], pts[(i + 1) % n]);
        let (dx, dy) = (q[0] - p[0], q[1] - p[1]);
        let l = (dx * dx + dy * dy).sqrt();
        (dx / l, dy / l)
    };
    // Bisector normal between incoming d0 and outgoing d1, pointing along d1.
    let bisector = |d0: (f32, f32), d1: (f32, f32)| {
        let (x, y) = (d0.0 + d1.0, d0.1 + d1.1);
        if x * x + y * y < 1e-12 { d1.1.atan2(d1.0) } else { y.atan2(x) }
    };
    for i in 0..seg_count {
        let d = dir(i);
        let has_prev = closed && n > 2 || i > 0;
        let has_next = closed && n > 2 || i + 1 < seg_count;
        let angle_a = if has_prev { bisector(dir((i + seg_count - 1) % seg_count), d) } else { CAP };
        let angle_b = if has_next {
            let a = bisector(d, dir((i + 1) % seg_count));
            // Pointing back into this segment.
            if a > 0.0 { a - std::f32::consts::PI } else { a + std::f32::consts::PI }
        } else { CAP };
        out.push(Segment { a: pts[i], b: pts[(i + 1) % n], angle_a, angle_b, width, color });
    }
}

/// Appends a fixture's instances (lights in beam order, then its ring) with
/// the matrix regularized at `min_half` (see `FixtureCanvasData::matrix`).
pub fn push_fixture(buf: &mut InstanceBuffers, f: &FixtureCanvasData, world: (f32, f32), min_half: f32) {
    let start = buf.len();
    for _ in 0..instance_count(f) {
        buf.push((0.0, 0.0), affine::IDENTITY, [0.0; 4], [0, 0, 0, 0]);
    }
    write_fixture(buf, start, f, world, min_half);
}

/// (Re)writes a fixture's instance geometry at `start` (and its ring colour).
pub fn write_fixture(buf: &mut InstanceBuffers, start: usize, f: &FixtureCanvasData, world: (f32, f32), min_half: f32) {
    let wx = f.world_x * world.0;
    let wy = f.world_y * world.1;
    let base = style::base_alpha(f);
    match light_layout(f) {
        LightLayout::None => {}
        LightLayout::Single => {
            let m = f.matrix(min_half);
            let (rx, ry) = (f.width * 16.0, f.height * 16.0);
            let max_r = rx.max(ry);
            buf.set(start, (wx, wy), scale_cols(&m, rx, ry), [SHAPE_FILL_ELLIPSE, 0.0, 0.0, base]);
            let (color, alpha) = ring_paint(f, &m);
            buf.set(start + 1, (wx, wy), m, [SHAPE_RING_CIRCLE, max_r, 0.0, alpha]);
            set_color(buf, start + 1, color);
        }
        LightLayout::Multi => {
            let m = f.matrix(min_half);
            let (half_w, half_h) = f.half_size();
            let r = multi_head_radius(f);
            for (j, beam) in f.beams.iter().enumerate() {
                let (dx, dy) = affine::apply(&m, beam.local_x * half_w * 2.0, beam.local_y * half_h * 2.0);
                buf.set(start + j, (wx + dx, wy + dy), scale_cols(&m, r, r), [SHAPE_FILL_ELLIPSE, 0.0, 0.0, base]);
            }
            let ring = start + f.beams.len();
            let (color, alpha) = ring_paint(f, &m);
            buf.set(ring, (wx, wy), m, [SHAPE_RING_RRECT, half_w, half_h, alpha]);
            set_color(buf, ring, color);
        }
        LightLayout::Kind => {
            let segs = instanced_body(f).unwrap_or_default();
            let mut i = start;
            // Body below the emitters (dimmed when a nearer fixture covers it).
            let body_alpha = base * if f.occluded { style::OCCLUDED_ALPHA } else { 1.0 };
            for sg in &segs {
                set_segment(buf, i, sg, sg.width, 1.5, body_alpha);
                set_color(buf, i, sg.color);
                i += 1;
            }
            for beam in &f.beams {
                let r = if beam.emitter_radius > 0.0 { beam.emitter_radius } else { 4.0 };
                // femtovg fills a beam's dots as one path: concave (stencil) with ≥ 2 dots.
                let concave = if beam.emitters.len() > 1 { 1.0 } else { 0.0 };
                for e in &beam.emitters {
                    buf.set(i, (e[0], e[1]), [r, 0.0, 0.0, r], [SHAPE_FILL_ELLIPSE, concave, 0.0, base]);
                    i += 1;
                }
            }
            // Selection outline along the body (alpha 0 = off).
            let (color, alpha) = outline_paint(f);
            for sg in &segs {
                set_segment(buf, i, sg, 0.5, 2.0, alpha);
                set_color(buf, i, color);
                i += 1;
            }
        }
    }
}

/// Stroke segment instance: width max(`min_world`, `min_px` / scale).
fn set_segment(buf: &mut InstanceBuffers, i: usize, sg: &Segment, min_world: f32, min_px: f32, alpha: f32) {
    buf.set(i, (sg.a[0], sg.a[1]), [sg.b[0], sg.b[1], sg.angle_a, sg.angle_b], [SHAPE_SEGMENT, min_world, min_px, alpha]);
}

/// Outline of a kind fixture: border colour at base alpha, or alpha 0 when
/// it is neither selected nor highlighted.
fn outline_paint(f: &FixtureCanvasData) -> ([u8; 4], f32) {
    if !style::outline_highlighted(f) { return ([0, 0, 0, 0], 0.0); }
    let c = style::border_color(f.selected, f.remote_selection_color, f.effect_role);
    (style::color_bytes(c), style::base_alpha(f))
}

/// Rewrites the selection-dependent paint of a fixture (ring of a classic
/// fixture, outline segments of a kind body). Returns the changed instance
/// range.
pub fn write_ring_paint(buf: &mut InstanceBuffers, start: usize, f: &FixtureCanvasData, min_half: f32) -> Option<(usize, usize)> {
    let (range, color, alpha) = match light_layout(f) {
        LightLayout::Single => {
            let (c, a) = ring_paint(f, &f.matrix(min_half));
            ((start + 1, start + 2), c, a)
        }
        LightLayout::Multi => {
            let (c, a) = ring_paint(f, &f.matrix(min_half));
            ((start + f.beams.len(), start + f.beams.len() + 1), c, a)
        }
        LightLayout::Kind => {
            let segs = instanced_body(f).map_or(0, |s| s.len());
            if segs == 0 { return None; }
            let end = start + instance_count(f);
            let (c, a) = outline_paint(f);
            ((end - segs, end), c, a)
        }
        LightLayout::None => return None,
    };
    let first = range.0;
    if buf.geom[first * FLOATS_PER_INSTANCE + 9] == alpha && buf.colors[first * 4..first * 4 + 4] == color { return None; }
    for i in range.0..range.1 {
        buf.geom[i * FLOATS_PER_INSTANCE + 9] = alpha;
        set_color(buf, i, color);
    }
    Some(range)
}

/// Writes the light colours of a fixture for this frame (heads / emitters
/// in beam order; rings and strip bodies keep their colours).
/// `body_segs`: number of instanced body segments before the emitters.
pub fn write_light_colors(buf: &mut InstanceBuffers, start: usize, body_segs: usize, f: &FixtureCanvasData, dmx: &[u8], t_sec: f64) {
    use crate::photometry::{PhotoRefs, fixture_rgb};
    let rgba = |c: [u8; 3]| [c[0], c[1], c[2], 255];
    match light_layout(f) {
        LightLayout::None => {}
        LightLayout::Single => {
            let c = match f.beams.first() {
                Some(beam) => fixture_rgb(f, &PhotoRefs::from_beam(beam), dmx, t_sec),
                None => fixture_rgb(f, &PhotoRefs::from_fixture(f), dmx, t_sec),
            };
            set_color(buf, start, rgba(c));
        }
        LightLayout::Multi => {
            let out = &mut buf.colors[start * 4..(start + f.beams.len()) * 4];
            for (beam, px) in f.beams.iter().zip(out.chunks_exact_mut(4)) {
                px.copy_from_slice(&rgba(fixture_rgb(f, &PhotoRefs::from_beam(beam), dmx, t_sec)));
            }
        }
        LightLayout::Kind => {
            let mut i = start + body_segs;
            for beam in &f.beams {
                if beam.emitters.is_empty() { continue; }
                let c = rgba(fixture_rgb(f, &PhotoRefs::from_beam(beam), dmx, t_sec));
                for _ in &beam.emitters {
                    set_color(buf, i, c);
                    i += 1;
                }
            }
        }
    }
}

/// Sets the RGBA bytes of instance `i`.
pub fn set_color(buf: &mut InstanceBuffers, i: usize, c: [u8; 4]) {
    buf.colors[i * 4..i * 4 + 4].copy_from_slice(&c);
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(json: &str) -> FixtureCanvasData {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn single_head_is_ellipse_plus_ring() {
        let f = fixture(r#"{"id":"a","name":"","worldX":0.5,"worldY":0.25,"width":2,"height":1,"svg":null,"channelStart":0}"#);
        let mut buf = InstanceBuffers::default();
        push_fixture(&mut buf, &f, (1000.0, 1000.0), affine::MIN_HALF_EXTENT);
        assert_eq!(buf.len(), 2);
        assert_eq!(&buf.geom[0..10], &[500.0, 250.0, 32.0, 0.0, 0.0, 16.0, SHAPE_FILL_ELLIPSE, 0.0, 0.0, 1.0]);
        assert_eq!(&buf.geom[10..19], &[500.0, 250.0, 1.0, 0.0, 0.0, 1.0, SHAPE_RING_CIRCLE, 32.0, 0.0]);
        // Unselected ring: 0.22 white.
        assert_eq!(&buf.colors[4..8], &[255, 255, 255, 56]);
    }

    #[test]
    fn multi_head_dots_follow_the_matrix() {
        let f = fixture(r#"{"id":"m","name":"","worldX":0.5,"worldY":0.5,"width":2,"height":1,"transform":[0,1,-1,0],"svg":null,"channelStart":0,
            "beams":[{"id":"1","localX":-0.25,"localY":0},{"id":"2","localX":0.25,"localY":0}]}"#);
        let mut buf = InstanceBuffers::default();
        push_fixture(&mut buf, &f, (1000.0, 1000.0), affine::MIN_HALF_EXTENT);
        assert_eq!(buf.len(), 3);
        // Beam 2: local (18, 0) rotated 90° → (0, 18).
        assert!((buf.geom[10] - 500.0).abs() < 1e-4 && (buf.geom[11] - 518.0).abs() < 1e-4);
        assert_eq!(buf.geom[20 + 6], SHAPE_RING_RRECT);
    }

    #[test]
    fn thin_ring_gets_alpha_squared() {
        // 1 px ring: at full scale 1 px (no change); squashed to a quarter:
        // average scale (1 + 0.25)/2 → width 0.625 px → alpha 0.390625;
        // squashed to 0.2 both ways: width 0.2 px → alpha 0.04.
        assert_eq!(ring_alpha_factor(&[1.0, 0.0, 0.0, 1.0]), 1.0);
        assert!((ring_alpha_factor(&[1.0, 0.0, 0.0, 0.25]) - 0.390625).abs() < 1e-6);
        assert!((ring_alpha_factor(&[0.2, 0.0, 0.0, 0.2]) - 0.04).abs() < 1e-6);
    }
}
