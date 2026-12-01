//! One frame of the editor canvas: femtovg for the background, labels and
//! the few complex fixture parts, the instanced pass (`gpu.rs`) for all
//! heads, emitters, rings and strip bodies, interleaved as `frame.rs`
//! plans it so the far → near order is kept.

// Native builds (unit tests) have no WebGL: the drawing half is unused there.
#![cfg_attr(not(target_arch = "wasm32"), allow(dead_code, unused_imports))]

use std::collections::HashMap;
use femtovg::{Canvas, Color, Paint, Path, renderer::OpenGl};
use crate::femto_parts;
use crate::frame::{FemtoPart, Pass, FramePlan, Planner, viewport_world};
use crate::instances;
use crate::scene::{Scene, grow};
use crate::style::{LABEL_MIN_SCALE, base_alpha};
use crate::svg_render::SvgCachedFixture;
use crate::types::FixtureCanvasData;

pub struct RenderState {
    pub cam_x: f32,
    pub cam_y: f32,
    pub scale: f32,
    pub viewport_w: f32,
    pub viewport_h: f32,
    pub world_w: f32,
    pub world_h: f32,
    pub is_marquee: bool,
    pub marquee_sx: f32,
    pub marquee_sy: f32,
    pub marquee_ex: f32,
    pub marquee_ey: f32,
    pub font_id: Option<femtovg::FontId>,
    /// View face id (top 0, bottom 1, front 2, back 3, left 4, right 5;
    /// `ViewFace` ids of view-faces.ts). Side faces draw a ground line.
    pub face: u8,
    /// Draw the fixture names at every zoom level (embedded views);
    /// otherwise only from `LABEL_MIN_SCALE` on.
    pub always_labels: bool,
}

impl RenderState {
    /// True for faces that look at the stage from the side (front, back,
    /// left, right): height runs up the screen, the floor is the line v = 0.
    pub fn is_side_face(&self) -> bool {
        self.face >= 2
    }

    /// World size as a tuple.
    pub fn world(&self) -> (f32, f32) {
        (self.world_w, self.world_h)
    }
}

impl Default for RenderState {
    fn default() -> Self {
        Self {
            cam_x: 0.0, cam_y: 0.0, scale: 1.0,
            viewport_w: 800.0, viewport_h: 600.0,
            world_w: 1000.0, world_h: 1000.0,
            is_marquee: false,
            marquee_sx: 0.0, marquee_sy: 0.0, marquee_ex: 0.0, marquee_ey: 0.0,
            font_id: None,
            face: 0,
            always_labels: false,
        }
    }
}

// ── Frame preparation (CPU) ─────────────────────────────────────────────────

/// Plans the frame and brings the instance data up to date for it:
/// widening of collapsed fixtures at this zoom and the light colours of
/// all visible fixtures. Returns the plan.
pub fn prepare_frame(
    planner: &mut Planner,
    scene: &mut Scene,
    fixtures: &[FixtureCanvasData],
    state: &RenderState,
) -> FramePlan {
    let plan = planner.plan(scene, fixtures, state);
    for &i in &plan.visible {
        scene.rewiden(i as usize, &fixtures[i as usize], state.world(), state.scale);
    }
    plan
}

/// Smallest DMX range [lo, hi) the visible fixtures read (empty: none).
pub fn dmx_range(scene: &Scene, plan: &FramePlan) -> (u32, u32) {
    let mut range: Option<(u32, u32)> = None;
    for &i in &plan.visible {
        if let Some((lo, hi)) = scene.info[i as usize].dmx {
            range = Some(match range {
                None => (lo, hi + 1),
                Some((a, b)) => (a.min(lo), b.max(hi + 1)),
            });
        }
    }
    range.unwrap_or((0, 0))
}

/// Writes this frame's light colours of the visible fixtures.
pub fn update_colors(scene: &mut Scene, fixtures: &[FixtureCanvasData], plan: &FramePlan, dmx: &[u8], t_sec: f64) {
    for &i in &plan.visible {
        let info = &scene.info[i as usize];
        if info.inst_len == 0 { continue; }
        let f = &fixtures[i as usize];
        let (lo, hi) = (info.inst_start as usize, (info.inst_start + info.inst_len) as usize);
        if info.direct != u32::MAX && !crate::photometry::highlight_on(f, t_sec) {
            write_direct_colors(scene, i as usize, f, dmx);
        } else {
            instances::write_light_colors(&mut scene.inst, lo, info.body_segs as usize, f, dmx, t_sec);
        }
        grow(&mut scene.color_dirty, lo, hi);
    }
}

/// Fast path of plain RGB pixels: colour bytes straight from the DMX buffer.
fn write_direct_colors(scene: &mut Scene, i: usize, f: &FixtureCanvasData, dmx: &[u8]) {
    let info = &scene.info[i];
    let at = |k: u32| dmx.get(k as usize).copied().unwrap_or(0);
    let mut idx = scene.direct[info.direct as usize..].chunks_exact(3);
    let colors = &mut scene.inst.colors;
    let mut put = |inst: usize, rgb: &[u32]| {
        colors[inst * 4..inst * 4 + 4].copy_from_slice(&[at(rgb[0]), at(rgb[1]), at(rgb[2]), 255]);
    };
    let start = info.inst_start as usize;
    match instances::light_layout(f) {
        instances::LightLayout::Single => put(start, idx.next().unwrap()),
        instances::LightLayout::Multi => {
            for j in 0..f.beams.len() { put(start + j, idx.next().unwrap()); }
        }
        instances::LightLayout::Kind => {
            let mut inst = start + info.body_segs as usize;
            for beam in f.beams.iter().filter(|b| !b.emitters.is_empty()) {
                let rgb = idx.next().unwrap();
                for _ in &beam.emitters {
                    put(inst, rgb);
                    inst += 1;
                }
            }
        }
        instances::LightLayout::None => {}
    }
}

// ── Background ──────────────────────────────────────────────────────────────

/// Procedural infinite grid (adaptive spacing: dots always ~15 px apart on screen).
fn draw_grid(canvas: &mut Canvas<OpenGl>, state: &RenderState) {
    if state.scale <= 0.5 { return; }
    let dot_spacing = (15.0_f32 / state.scale).max(25.0);
    let start_x = ((-state.cam_x / state.scale) / dot_spacing).floor() * dot_spacing;
    let start_y = ((-state.cam_y / state.scale) / dot_spacing).floor() * dot_spacing;
    let end_x = start_x + (state.viewport_w / state.scale) + dot_spacing * 2.0;
    let end_y = start_y + (state.viewport_h / state.scale) + dot_spacing * 2.0;

    let mut path = Path::new();
    let mut gx = start_x;
    while gx <= end_x {
        let mut gy = start_y;
        while gy <= end_y {
            // Snap every dot centre onto a pixel centre. The dots are only
            // ~1–2 px wide, so an unsnapped centre rasterizes differently
            // depending on its sub-pixel phase; with a non-integer screen
            // spacing that phase drifts across the viewport and produces
            // large bands of dimmer dots (only the AA fringe gets drawn).
            let sx = (gx * state.scale + state.cam_x).floor() + 0.5;
            let sy = (gy * state.scale + state.cam_y).floor() + 0.5;
            path.circle(sx, sy, 1.2 * state.scale);
            gy += dot_spacing;
        }
        gx += dot_spacing;
    }
    let paint = Paint::color(Color::rgba(255, 255, 255, 35)); // ~0.14 alpha
    canvas.fill_path(&mut path, &paint);
}

/// Side faces: the floor (world y = 0 ↔ height 0) as a ground line across
/// the viewport instead of a stage box (height is unbounded).
fn draw_ground(canvas: &mut Canvas<OpenGl>, state: &RenderState) {
    if !state.is_side_face() { return; }
    let gy = state.cam_y;
    if gy >= 0.0 && gy <= state.viewport_h {
        let mut ground = Path::new();
        ground.move_to(0.0, gy);
        ground.line_to(state.viewport_w, gy);
        let mut paint = Paint::color(Color::rgba(255, 255, 255, 90));
        paint.set_line_width(1.0);
        canvas.stroke_path(&mut ground, &paint);
    }
}

// ── Overlays ────────────────────────────────────────────────────────────────

/// Fixture names below their shapes (crisp screen-space text).
fn draw_labels(canvas: &mut Canvas<OpenGl>, state: &RenderState, scene: &Scene, planner: &mut Planner, fixtures: &[FixtureCanvasData]) {
    if !(state.always_labels || state.scale >= LABEL_MIN_SCALE) { return; }
    let Some(font_id) = state.font_id else { return };
    let mut paint = Paint::color(Color::rgba(230, 230, 230, 220));
    paint.set_font(&[font_id]);
    paint.set_text_align(femtovg::Align::Center);
    paint.set_text_baseline(femtovg::Baseline::Middle);
    paint.set_font_size(13.0); // Exactly 13px on screen!

    // Candidates: fixtures whose bounds come within a label's reach of the viewport.
    let reach = 80.0 / state.scale;
    let candidates = planner.visible(scene, reach, viewport_world(state, 0.0));
    for i in candidates {
        let fixture = &fixtures[i as usize];
        // Anchor below the drawn shape; 18px = half label box (10) + 8px gap.
        let (ax, ay) = scene.info[i as usize].label_anchor;
        let screen_x = ax * state.scale + state.cam_x;
        let screen_y = ay * state.scale + state.cam_y + 18.0;

        // Frustum Culling
        if screen_x + 50.0 < 0.0 || screen_x - 50.0 > state.viewport_w ||
           screen_y + 30.0 < 0.0 || screen_y - 30.0 > state.viewport_h {
            continue;
        }

        canvas.set_global_alpha(base_alpha(fixture));
        if let Ok(metrics) = canvas.measure_text(screen_x, screen_y, &fixture.name, &paint) {
            let half_w = metrics.width() / 2.0;
            let pad_x = 5.0;
            let pad_y = 3.5;

            let mut bg = Path::new();
            bg.rounded_rect(
                screen_x - half_w - pad_x,
                screen_y - 6.5 - pad_y,
                metrics.width() + pad_x * 2.0,
                13.0 + pad_y * 2.0,
                4.0,
            );
            canvas.fill_path(&mut bg, &Paint::color(Color::rgba(16, 16, 16, 210)));

            let mut border = Paint::color(Color::rgba(255, 255, 255, 35));
            border.set_line_width(1.0);
            canvas.stroke_path(&mut bg, &border);
        }
        let _ = canvas.fill_text(screen_x, screen_y, &fixture.name, &paint);
        canvas.set_global_alpha(1.0);
    }
}

/// Marquee selection (coordinates are world pixels; converted to screen pixels).
fn draw_marquee(canvas: &mut Canvas<OpenGl>, state: &RenderState) {
    if !state.is_marquee { return; }
    let to_screen_x = |wx: f32| wx * state.scale + state.cam_x;
    let to_screen_y = |wy: f32| wy * state.scale + state.cam_y;

    let sx = to_screen_x(state.marquee_sx);
    let sy = to_screen_y(state.marquee_sy);
    let ex = to_screen_x(state.marquee_ex);
    let ey = to_screen_y(state.marquee_ey);

    let x = f32::min(sx, ex);
    let y = f32::min(sy, ey);
    let w = (ex - sx).abs();
    let h = (ey - sy).abs();

    let mut path = Path::new();
    path.rect(x, y, w, h);

    canvas.fill_path(&mut path, &Paint::color(Color::rgba(251, 191, 36, 20)));

    let mut stroke_paint = Paint::color(Color::rgba(251, 191, 36, 191));
    stroke_paint.set_line_width(1.0);
    canvas.stroke_path(&mut path, &stroke_paint);
}

// ── Frame ───────────────────────────────────────────────────────────────────

/// Everything one frame draws with (borrowed from `WasmCanvas`).
pub struct FrameInput<'a> {
    pub state: &'a RenderState,
    pub fixtures: &'a [FixtureCanvasData],
    pub svg_cache: &'a HashMap<String, SvgCachedFixture>,
    pub dmx: &'a [u8],
    pub t_sec: f64,
}

/// Draws a planned frame (`prepare_frame` + `update_colors` done).
#[cfg(target_arch = "wasm32")]
pub fn draw_frame(
    canvas: &mut Canvas<OpenGl>,
    gpu: &mut crate::gpu::GpuPass,
    scene: &mut Scene,
    planner: &mut Planner,
    plan: &FramePlan,
    input: &FrameInput,
) {
    let state = input.state;
    canvas.set_size(state.viewport_w as u32, state.viewport_h as u32, 1.0);
    canvas.clear_rect(0, 0, state.viewport_w as u32, state.viewport_h as u32, Color::rgba(0, 0, 0, 0));
    canvas.reset_transform();
    draw_grid(canvas, state);
    draw_ground(canvas, state);

    // Fixtures (far → near) in camera space.
    canvas.translate(state.cam_x, state.cam_y);
    canvas.scale(state.scale, state.scale);
    let mut uploaded = false;
    for pass in &plan.passes {
        match pass {
            Pass::Femto(parts) => {
                for &(i, part) in parts {
                    draw_femto_part(canvas, input, scene, i as usize, part);
                }
            }
            Pass::Inst(ranges) => {
                // femtovg executes its queued commands first, then the instances on top.
                canvas.flush();
                if !uploaded {
                    gpu.upload(scene);
                    uploaded = true;
                }
                gpu.draw(state, ranges);
            }
        }
    }
    canvas.reset_transform();
    draw_labels(canvas, state, scene, planner, input.fixtures);
    draw_marquee(canvas, state);
    canvas.flush();
}

/// One femtovg part of a fixture.
#[cfg(target_arch = "wasm32")]
fn draw_femto_part(canvas: &mut Canvas<OpenGl>, input: &FrameInput, scene: &Scene, i: usize, part: FemtoPart) {
    let f = &input.fixtures[i];
    let (world, scale) = (input.state.world(), input.state.scale);
    match part {
        FemtoPart::KindBody => femto_parts::draw_kind_body(canvas, f, scale),
        FemtoPart::KindOverlay => femto_parts::draw_kind_overlay(canvas, f, world, scale, !scene.info[i].body_instanced),
        FemtoPart::Svg => femto_parts::draw_svg_part(canvas, f, world, scale, input.svg_cache, input.dmx, input.t_sec),
        FemtoPart::PickMark => femto_parts::draw_classic_pick_mark(canvas, f, world, scale),
    }
}
