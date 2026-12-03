//! Fixture parts drawn with femtovg (few per frame): kind bodies that are
//! not plain polylines, kind outlines and handles, custom SVG fixtures and
//! pick marks. The drawing code is unchanged from the single-pass renderer;
//! it only got split by part so the frame plan can interleave the parts
//! with the instanced pass (`frame.rs`).

use std::collections::HashMap;
use femtovg::{Canvas, Color, Paint, Path, Transform2D, renderer::OpenGl};
use crate::affine::MIN_HALF_EXTENT;
use crate::scene::draw_min_half;
use crate::style::{base_alpha, border_color, OCCLUDED_ALPHA};
use crate::svg_render::{SvgCachedFixture, draw_svg_fixture};
use crate::types::{BodyPrimitive, EffectRole, FixtureCanvasData, PickMark};

// ── Pick marks ─────────────────────────────

/// Outline a pick mark follows, in fixture-local space.
enum MarkShape {
    Rect { half_w: f32, half_h: f32 },
    Circle { r: f32 },
}

/// Draws a pick mark: the same ring just outside the fixture for every
/// mark, white (pickable) or selection yellow (current), plus a check
/// badge at its top-right corner when it is already taken. Sizes are in
/// screen px (divided by `scale`).
fn draw_pick_mark(canvas: &mut Canvas<OpenGl>, mark: PickMark, shape: MarkShape, scale: f32) {
    if mark == PickMark::None { return; }
    let lw = 2.0 / scale;
    let gap = 4.0 / scale;
    let mut ring = Path::new();
    let (bx, by) = match shape {
        MarkShape::Rect { half_w, half_h } => {
            let (w, h) = (half_w + gap, half_h + gap);
            ring.rounded_rect(-w, -h, w * 2.0, h * 2.0, 6.0 / scale);
            (w, -h)
        }
        MarkShape::Circle { r } => {
            let rr = r + gap + lw;
            ring.circle(0.0, 0.0, rr);
            (rr * std::f32::consts::FRAC_1_SQRT_2, -rr * std::f32::consts::FRAC_1_SQRT_2)
        }
    };
    let colour = if mark == PickMark::Current {
        border_color(true, None, EffectRole::None) // the selection yellow
    } else {
        Color::rgba(255, 255, 255, 230)
    };
    let mut stroke = Paint::color(colour);
    stroke.set_line_width(lw);
    canvas.stroke_path(&mut ring, &stroke);

    if mark == PickMark::Taken {
        // Badge: white disc with a dark check.
        let r = 6.0 / scale;
        let mut disc = Path::new();
        disc.circle(bx, by, r);
        canvas.fill_path(&mut disc, &Paint::color(Color::rgba(255, 255, 255, 255)));
        let mut check = Path::new();
        check.move_to(bx - r * 0.45, by + r * 0.02);
        check.line_to(bx - r * 0.1, by + r * 0.38);
        check.line_to(bx + r * 0.5, by - r * 0.35);
        let mut pen = Paint::color(Color::rgba(16, 16, 16, 255));
        pen.set_line_width(1.6 / scale);
        pen.set_line_cap(femtovg::LineCap::Round);
        pen.set_line_join(femtovg::LineJoin::Round);
        canvas.stroke_path(&mut check, &pen);
    }
}

/// Enters a classic fixture's frame (world position + projected matrix) at its base alpha.
fn enter_fixture(canvas: &mut Canvas<OpenGl>, f: &FixtureCanvasData, world: (f32, f32), scale: f32) {
    canvas.save();
    canvas.set_global_alpha(base_alpha(f));
    let m = f.matrix(draw_min_half(scale));
    canvas.translate(f.world_x * world.0, f.world_y * world.1);
    canvas.set_transform(&Transform2D([m[0], m[1], m[2], m[3], 0.0, 0.0]));
}

/// Pick mark of a classic (non-SVG) fixture, drawn above its ring.
pub fn draw_classic_pick_mark(canvas: &mut Canvas<OpenGl>, f: &FixtureCanvasData, world: (f32, f32), scale: f32) {
    enter_fixture(canvas, f, world, scale);
    let shape = if f.beams.len() > 1 {
        let (half_w, half_h) = f.half_size();
        MarkShape::Rect { half_w, half_h }
    } else {
        let max_r = (f.width * 16.0).max(f.height * 16.0);
        MarkShape::Circle { r: max_r + 2.0 / scale }
    };
    draw_pick_mark(canvas, f.mark, shape, scale);
    canvas.restore();
}

/// A custom SVG fixture: shapes with beam colours, selection ring, pick mark.
pub fn draw_svg_part(
    canvas: &mut Canvas<OpenGl>,
    f: &FixtureCanvasData,
    world: (f32, f32),
    scale: f32,
    svg_cache: &HashMap<String, SvgCachedFixture>,
    dmx: &[u8],
    t_sec: f64,
) {
    enter_fixture(canvas, f, world, scale);
    let (half_w, half_h) = f.half_size();
    let max_r = (f.width * 16.0).max(f.height * 16.0);
    if let Some(cached) = svg_cache.get(&f.id) {
        draw_svg_fixture(canvas, cached, f, dmx, half_w, half_h, scale, t_sec);
    }
    // Selection ring on top
    if f.selected {
        let lw = crate::style::RING_WIDTH_PX / scale;
        let mut ring_path = Path::new();
        if f.beams.len() > 1 {
            ring_path.rounded_rect(-half_w, -half_h, half_w * 2.0, half_h * 2.0, 4.0 / scale);
        } else {
            ring_path.circle(0.0, 0.0, max_r + lw);
        }
        let mut stroke = Paint::color(border_color(true, None, EffectRole::None));
        stroke.set_line_width(lw);
        canvas.stroke_path(&mut ring_path, &stroke);
    }
    draw_pick_mark(canvas, f.mark, MarkShape::Rect { half_w, half_h }, scale);
    canvas.restore();
}

// ── Fixture-kind drawing (ADR §5.6) ─────────────────────────────────────────

/// RGBA bytes → femtovg color.
fn rgba(c: [u8; 4]) -> Color {
    Color::rgba(c[0], c[1], c[2], c[3])
}

/// Builds the path of a body primitive.
fn primitive_path(p: &BodyPrimitive) -> Path {
    let mut path = Path::new();
    match p {
        BodyPrimitive::Polyline { points, closed, .. } => {
            if let Some(first) = points.first() {
                path.move_to(first[0], first[1]);
                for q in &points[1..] { path.line_to(q[0], q[1]); }
                if *closed { path.close(); }
            }
        }
        BodyPrimitive::Polygon { points, .. } => {
            if let Some(first) = points.first() {
                path.move_to(first[0], first[1]);
                for q in &points[1..] { path.line_to(q[0], q[1]); }
                path.close();
            }
        }
        BodyPrimitive::Circle { center, radius, .. } => path.circle(center[0], center[1], *radius),
        BodyPrimitive::Rect { rect, radius, .. } => {
            if *radius > 0.0 { path.rounded_rect(rect[0], rect[1], rect[2], rect[3], *radius); }
            else { path.rect(rect[0], rect[1], rect[2], rect[3]); }
        }
    }
    path
}

/// Body primitives of a kind fixture with their styles (polyline default:
/// dark substrate), dimmed when a nearer fixture covers it. Kind geometry
/// is in WORLD pixels (no fixture transform).
pub fn draw_kind_body(canvas: &mut Canvas<OpenGl>, fixture: &FixtureCanvasData, scale: f32) {
    canvas.save();
    canvas.set_global_alpha(base_alpha(fixture) * if fixture.occluded { OCCLUDED_ALPHA } else { 1.0 });
    for p in &fixture.body {
        let mut path = primitive_path(p);
        match p {
            BodyPrimitive::Polyline { width, style, points, .. } => {
                let color = style.stroke.map(rgba).unwrap_or(Color::rgba(40, 40, 40, 220));
                let mut paint = Paint::color(color);
                paint.set_line_width(width.max(1.5 / scale));
                paint.set_line_cap(femtovg::LineCap::Round);
                paint.set_line_join(femtovg::LineJoin::Round);
                canvas.stroke_path(&mut path, &paint);
                // A polyline seen end-on (e.g. an upright tube in the top view)
                // collapses to a point: draw it as a dot so it stays visible.
                if let Some(first) = points.first() {
                    let collapsed = points.iter().all(|q| (q[0] - first[0]).abs() < 0.5 && (q[1] - first[1]).abs() < 0.5);
                    if collapsed {
                        let mut dot = Path::new();
                        dot.circle(first[0], first[1], (width / 2.0).max(MIN_HALF_EXTENT).max(1.5 / scale));
                        canvas.fill_path(&mut dot, &Paint::color(color));
                    }
                }
            }
            BodyPrimitive::Polygon { style, .. } | BodyPrimitive::Circle { style, .. } | BodyPrimitive::Rect { style, .. } => {
                if let Some(fill) = style.fill { canvas.fill_path(&mut path, &Paint::color(rgba(fill))); }
                if let Some(stroke) = style.stroke {
                    let mut paint = Paint::color(rgba(stroke));
                    paint.set_line_width(1.5 / scale);
                    canvas.stroke_path(&mut path, &paint);
                }
            }
        }
    }
    canvas.restore();
}

/// Draws a diamond (rotated square) anchor handle centred at (cx, cy).
/// Visual style mirrors the Vue `SpatialHandle.vue` origin handle:
/// solid primary-yellow fill, dark inner border, faint outer glow.
fn draw_diamond(canvas: &mut Canvas<OpenGl>, cx: f32, cy: f32, half_size: f32, fill: Color, stroke: Color, stroke_w: f32) {
    // Glow — translucent yellow outer stroke at ~2× the handle size.
    let mut glow_path = Path::new();
    let glow = half_size + (stroke_w * 4.0);
    glow_path.move_to(cx, cy - glow);
    glow_path.line_to(cx + glow, cy);
    glow_path.line_to(cx, cy + glow);
    glow_path.line_to(cx - glow, cy);
    glow_path.close();
    let mut glow_paint = Paint::color(Color::rgba(251, 191, 36, 60));
    glow_paint.set_line_width(stroke_w * 3.0);
    canvas.stroke_path(&mut glow_path, &glow_paint);

    // Main diamond shape — vertices at top, right, bottom, left.
    let mut path = Path::new();
    path.move_to(cx, cy - half_size);
    path.line_to(cx + half_size, cy);
    path.line_to(cx, cy + half_size);
    path.line_to(cx - half_size, cy);
    path.close();
    canvas.fill_path(&mut path, &Paint::color(fill));
    let mut sp = Paint::color(stroke);
    sp.set_line_width(stroke_w);
    sp.set_line_join(femtovg::LineJoin::Miter);
    canvas.stroke_path(&mut path, &sp);
}

/// Selection outline (when `outline`: not drawn by the instanced pass) and
/// active handles (anchors when selected, all in edit mode) of a kind fixture.
pub fn draw_kind_overlay(canvas: &mut Canvas<OpenGl>, fixture: &FixtureCanvasData, world: (f32, f32), scale: f32, outline: bool) {
    canvas.save();
    canvas.set_global_alpha(base_alpha(fixture));
    if outline && (fixture.selected || fixture.remote_selection_color.is_some() || fixture.effect_role != EffectRole::None) {
        let mut stroke = Paint::color(border_color(fixture.selected, fixture.remote_selection_color, fixture.effect_role));
        stroke.set_line_width((crate::style::RING_WIDTH_PX / scale).max(0.5));
        stroke.set_line_cap(femtovg::LineCap::Round);
        stroke.set_line_join(femtovg::LineJoin::Round);
        if fixture.body.is_empty() {
            let hw = fixture.width * 18.0;
            let hh = fixture.height * 18.0;
            let mut path = Path::new();
            path.rounded_rect(fixture.world_x * world.0 - hw, fixture.world_y * world.1 - hh, hw * 2.0, hh * 2.0, 4.0 / scale);
            canvas.stroke_path(&mut path, &stroke);
        } else {
            for p in &fixture.body {
                let mut path = primitive_path(p);
                canvas.stroke_path(&mut path, &stroke);
            }
        }
    }

    let handle_r = 6.0 / scale;
    let stroke_w = 1.5 / scale;
    let accent = Color::rgba(251, 191, 36, 255);
    let dark = Color::rgba(20, 20, 20, 255);
    let mut outline_paint = Paint::color(accent);
    outline_paint.set_line_width(stroke_w);
    for h in fixture.handles.iter().filter(|h| h.active(fixture.selected, fixture.edit_mode)) {
        if fixture.focused_handle.as_deref() == Some(h.id.as_str()) {
            let mut halo = Path::new();
            halo.circle(h.x, h.y, handle_r * 1.9);
            let mut halo_paint = Paint::color(Color::rgba(251, 191, 36, 90));
            halo_paint.set_line_width((2.5 / scale).max(1.0));
            canvas.stroke_path(&mut halo, &halo_paint);
        }
        match h.role.as_str() {
            "anchor" => draw_diamond(canvas, h.x, h.y, handle_r * 1.2, accent, Color::rgba(0, 0, 0, 128), stroke_w),
            "midpoint" => {
                let mid_r = 4.5 / scale;
                let mut dot = Path::new();
                dot.circle(h.x, h.y, mid_r);
                canvas.fill_path(&mut dot, &Paint::color(Color::rgba(251, 191, 36, 150)));
                let arm = mid_r * 0.5;
                let mut plus = Path::new();
                plus.move_to(h.x - arm, h.y);
                plus.line_to(h.x + arm, h.y);
                plus.move_to(h.x, h.y - arm);
                plus.line_to(h.x, h.y + arm);
                let mut plus_paint = Paint::color(dark);
                plus_paint.set_line_width(1.2 / scale);
                canvas.stroke_path(&mut plus, &plus_paint);
            }
            _ => {
                let mut c = Path::new();
                c.circle(h.x, h.y, handle_r);
                canvas.fill_path(&mut c, &Paint::color(dark));
                canvas.stroke_path(&mut c, &outline_paint);
            }
        }
    }
    canvas.restore();
}
