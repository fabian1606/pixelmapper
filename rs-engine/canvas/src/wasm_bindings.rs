use std::collections::HashMap;
use wasm_bindgen::prelude::*;
use femtovg::{Canvas, renderer::OpenGl};
use crate::spatial::SpatialIndex;
use crate::types::{BodyPrimitive, FixtureCanvasData};
use crate::svg_render::{SvgCachedFixture, parse_svg};

const FIXTURE_RADIUS: f32 = 18.0;

/// Squared distance from a point to the closest segment of a polyline.
/// Returns true if any segment is within sqrt(threshold_sq).
fn point_near_polyline_sq(px: f32, py: f32, points: &[[f32; 2]], threshold_sq: f32) -> bool {
    if points.len() < 2 { return false; }
    for i in 0..points.len() - 1 {
        let ax = points[i][0];
        let ay = points[i][1];
        let bx = points[i + 1][0];
        let by = points[i + 1][1];
        let dx = bx - ax;
        let dy = by - ay;
        let seg_len_sq = dx * dx + dy * dy;
        if seg_len_sq < 0.0001 {
            let qx = px - ax;
            let qy = py - ay;
            if qx * qx + qy * qy <= threshold_sq { return true; }
            continue;
        }
        let t = ((px - ax) * dx + (py - ay) * dy) / seg_len_sq;
        let t = t.clamp(0.0, 1.0);
        let cx = ax + dx * t;
        let cy = ay + dy * t;
        let qx = px - cx;
        let qy = py - cy;
        if qx * qx + qy * qy <= threshold_sq { return true; }
    }
    false
}

/// Even-odd point-in-polygon test.
fn point_in_polygon(px: f32, py: f32, points: &[[f32; 2]]) -> bool {
    let mut inside = false;
    let n = points.len();
    if n < 3 { return false; }
    let mut j = n - 1;
    for i in 0..n {
        let (xi, yi) = (points[i][0], points[i][1]);
        let (xj, yj) = (points[j][0], points[j][1]);
        if (yi > py) != (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi + f32::EPSILON) + xi {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// Precise hit test of a kind fixture: body primitives (within `tol` world
/// pixels) or emitter dots.
fn kind_hit(f: &FixtureCanvasData, wx: f32, wy: f32, tol: f32) -> bool {
    for p in &f.body {
        let hit = match p {
            BodyPrimitive::Polyline { points, closed, width, .. } => {
                let reach = width * 0.5 + tol;
                let mut pts = points.clone();
                if *closed { if let Some(first) = points.first() { pts.push(*first); } }
                point_near_polyline_sq(wx, wy, &pts, reach * reach)
            }
            BodyPrimitive::Polygon { points, .. } => point_in_polygon(wx, wy, points),
            BodyPrimitive::Circle { center, radius, .. } => {
                let d = ((wx - center[0]).powi(2) + (wy - center[1]).powi(2)).sqrt();
                d <= radius + tol
            }
            BodyPrimitive::Rect { rect, .. } => {
                wx >= rect[0] - tol && wx <= rect[0] + rect[2] + tol && wy >= rect[1] - tol && wy <= rect[1] + rect[3] + tol
            }
        };
        if hit { return true; }
    }
    f.beams.iter().any(|b| {
        let r = if b.emitter_radius > 0.0 { b.emitter_radius } else { 4.0 } + tol;
        b.emitters.iter().any(|e| (wx - e[0]).powi(2) + (wy - e[1]).powi(2) <= r * r)
    })
}

#[wasm_bindgen]
pub struct WasmCanvas {
    #[wasm_bindgen(skip)]
    pub canvas: Option<Canvas<OpenGl>>,
    #[wasm_bindgen(skip)]
    pub spatial_index: SpatialIndex,
    #[wasm_bindgen(skip)]
    pub fixtures: Vec<FixtureCanvasData>,
    #[wasm_bindgen(skip)]
    pub render_state: crate::render::RenderState,
    #[wasm_bindgen(skip)]
    pub svg_cache: HashMap<String, SvgCachedFixture>,
    #[wasm_bindgen(skip)]
    pub remote_selection_colors: HashMap<String, [u8; 3]>,
    /// Roles of the focused effect by fixture id (reapplied after a fixture sync).
    #[wasm_bindgen(skip)]
    pub effect_roles: HashMap<String, crate::types::EffectRole>,
}

#[wasm_bindgen]
impl WasmCanvas {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        #[cfg(feature = "console_error_panic_hook")]
        console_error_panic_hook::set_once();

        Self {
            canvas: None,
            spatial_index: SpatialIndex::new(),
            fixtures: Vec::new(),
            render_state: crate::render::RenderState::default(),
            svg_cache: HashMap::new(),
            remote_selection_colors: HashMap::new(),
            effect_roles: HashMap::new(),
        }
    }

    #[wasm_bindgen]
    pub fn init_gl(&mut self, html_canvas: web_sys::HtmlCanvasElement) -> Result<(), JsValue> {
        let renderer = OpenGl::new_from_html_canvas(&html_canvas)
            .map_err(|e| JsValue::from_str(&format!("Failed to create OpenGl renderer: {:?}", e)))?;

        let mut femto_canvas = Canvas::new(renderer)
            .map_err(|e| JsValue::from_str(&format!("Failed to create Femtovg Canvas: {:?}", e)))?;

        if let Ok(font_id) = femto_canvas.add_font_mem(include_bytes!("fonts/Roboto-Regular.ttf")) {
            self.render_state.font_id = Some(font_id);
        } else {
            eprintln!("[canvas] Failed to load font into canvas");
        }

        self.canvas = Some(femto_canvas);
        Ok(())
    }

    #[wasm_bindgen]
    pub fn sync_fixtures(&mut self, serialized_fixtures: &str) -> Result<(), JsValue> {
        let fixtures: Vec<FixtureCanvasData> = serde_json::from_str(serialized_fixtures)
            .map_err(|e| JsValue::from_str(&format!("Failed to parse fixtures: {}", e)))?;

        // Rebuild SVG cache: parse new/changed SVGs, drop removed ones
        let mut new_cache: HashMap<String, SvgCachedFixture> = HashMap::new();
        for f in &fixtures {
            if let Some(svg_data) = &f.svg {
                // Reuse existing cached entry if the fixture id is already present
                // (SVG string doesn't change unless the fixture definition changed)
                if let Some(cached) = self.svg_cache.remove(&f.id) {
                    new_cache.insert(f.id.clone(), cached);
                } else if let Some(parsed) = parse_svg(svg_data, &f.beams) {
                    new_cache.insert(f.id.clone(), parsed);
                }
            }
        }
        self.svg_cache = new_cache;

        self.fixtures = fixtures;
        // Reapply remote selection colors (lost during deserialization since field is #[serde(skip)])
        for f in &mut self.fixtures {
            f.remote_selection_color = self.remote_selection_colors.get(&f.id).copied();
            f.effect_role = self.effect_roles.get(&f.id).copied().unwrap_or_default();
        }
        self.spatial_index.rebuild(
            &self.fixtures,
            self.render_state.world_w,
            self.render_state.world_h,
        );
        Ok(())
    }

    /// Update selection state without a full R-Tree rebuild.
    #[wasm_bindgen]
    pub fn set_selected(&mut self, ids: js_sys::Array) {
        let id_set: std::collections::HashSet<String> =
            ids.iter().filter_map(|v| v.as_string()).collect();
        for f in &mut self.fixtures {
            f.selected = id_set.contains(&f.id);
        }
    }

    /// Update remote collaborator selections. Accepts JSON: [{id, r, g, b}]
    #[wasm_bindgen]
    pub fn set_remote_selections(&mut self, json: &str) {
        #[derive(serde::Deserialize)]
        struct Entry { id: String, r: u8, g: u8, b: u8 }
        let entries: Vec<Entry> = serde_json::from_str(json).unwrap_or_default();
        self.remote_selection_colors = entries.into_iter().map(|e| (e.id, [e.r, e.g, e.b])).collect();
        for f in &mut self.fixtures {
            f.remote_selection_color = self.remote_selection_colors.get(&f.id).copied();
        }
    }

    /// Member mode of the effect timeline. Accepts JSON
    /// `{ "members": [id…], "dimmed": [id…] }`; empty lists end the mode.
    #[wasm_bindgen]
    pub fn set_effect_focus(&mut self, json: &str) {
        #[derive(serde::Deserialize, Default)]
        struct Focus {
            #[serde(default)]
            members: Vec<String>,
            #[serde(default)]
            dimmed: Vec<String>,
        }
        let focus: Focus = serde_json::from_str(json).unwrap_or_default();
        let mut roles = HashMap::new();
        for id in focus.dimmed {
            roles.insert(id, crate::types::EffectRole::Dimmed);
        }
        // A member wins over a dimmed entry of the same id.
        for id in focus.members {
            roles.insert(id, crate::types::EffectRole::Member);
        }
        self.effect_roles = roles;
        for f in &mut self.fixtures {
            f.effect_role = self.effect_roles.get(&f.id).copied().unwrap_or_default();
        }
    }

    #[wasm_bindgen]
    pub fn set_camera(&mut self, x: f32, y: f32, scale: f32) {
        self.render_state.cam_x = x;
        self.render_state.cam_y = y;
        self.render_state.scale = scale;
    }

    #[wasm_bindgen]
    pub fn set_viewport(&mut self, w: f32, h: f32) {
        self.render_state.viewport_w = w;
        self.render_state.viewport_h = h;
    }

    #[wasm_bindgen]
    pub fn set_world(&mut self, w: f32, h: f32) {
        self.render_state.world_w = w;
        self.render_state.world_h = h;
    }

    #[wasm_bindgen]
    pub fn set_marquee(&mut self, is_active: bool, sx: f32, sy: f32, ex: f32, ey: f32) {
        self.render_state.is_marquee = is_active;
        self.render_state.marquee_sx = sx;
        self.render_state.marquee_sy = sy;
        self.render_state.marquee_ex = ex;
        self.render_state.marquee_ey = ey;
    }

    #[wasm_bindgen]
    pub fn draw(&mut self, dmx_buffer: &[u8], elapsed_ms: f64) {
        if let Some(canvas) = &mut self.canvas {
            crate::render::draw_frame(canvas, &self.render_state, &self.fixtures, &self.svg_cache, dmx_buffer, elapsed_ms / 1000.0);
        }
    }

    /// Hit test in viewport space. Returns fixture id or undefined.
    ///
    /// Kind fixtures are tested precisely against their body and emitters so
    /// the AABB doesn't produce false positives (e.g. between strip bends);
    /// other fixtures use the AABB result directly.
    #[wasm_bindgen]
    pub fn hit_test(&self, vx: f32, vy: f32) -> Option<String> {
        let scale = self.render_state.scale;
        let wx = (vx - self.render_state.cam_x) / scale;
        let wy = (vy - self.render_state.cam_y) / scale;

        let hit_dist = (8.0 / scale).max(2.0);

        let candidate_ids = self.spatial_index.hit_test_all(wx, wy);
        for cid in &candidate_ids {
            // Look up the actual fixture data to decide precise vs AABB.
            let f = match self.fixtures.iter().find(|f| f.id == *cid) {
                Some(f) => f,
                None => continue,
            };
            if f.is_kind() {
                if kind_hit(f, wx, wy, hit_dist) { return Some(f.id.clone()); }
                // AABB hit but not on the body.
                continue;
            }
            return Some(f.id.clone());
        }
        None
    }

    /// Returns fixture id if viewport point is over a rotation corner handle.
    /// Only multi-beam fixtures have rotation handles.
    #[wasm_bindgen]
    pub fn hit_test_rotation_zone(&self, vx: f32, vy: f32) -> Option<String> {
        let scale = self.render_state.scale;
        let world_w = self.render_state.world_w;
        let world_h = self.render_state.world_h;

        let wx = (vx - self.render_state.cam_x) / scale;
        let wy = (vy - self.render_state.cam_y) / scale;

        let hit_r = 8.0 / scale;
        let margin = 6.0 / scale;

        for fixture in &self.fixtures {
            if fixture.beams.len() <= 1 { continue; }
            // Kind fixtures expose their own handles instead of rotation corners.
            if fixture.is_kind() { continue; }

            let fx = fixture.world_x * world_w;
            let fy = fixture.world_y * world_h;
            let hw = FIXTURE_RADIUS * fixture.width;
            let hh = FIXTURE_RADIUS * fixture.height;

            let rot = fixture.rotation.to_radians();
            let cos_r = rot.cos();
            let sin_r = rot.sin();
            let dx = wx - fx;
            let dy = wy - fy;
            let lx =  dx * cos_r + dy * sin_r;
            let ly = -dx * sin_r + dy * cos_r;

            let corners = [
                (-hw - margin, -hh - margin),
                ( hw + margin, -hh - margin),
                (-hw - margin,  hh + margin),
                ( hw + margin,  hh + margin),
            ];
            for (cx, cy) in corners {
                if (lx - cx).abs() <= hit_r && (ly - cy).abs() <= hit_r {
                    return Some(fixture.id.clone());
                }
            }
        }
        None
    }

    /// Hit-test for fixture-kind handles. Returns `"<fixtureId>\u{1f}<handleId>"`
    /// for the nearest active handle (anchors when the fixture is selected,
    /// all handles in edit mode). Vertex/anchor handles win over midpoints.
    #[wasm_bindgen]
    pub fn hit_test_handle(&self, vx: f32, vy: f32) -> Option<String> {
        let scale = self.render_state.scale;
        let wx = (vx - self.render_state.cam_x) / scale;
        let wy = (vy - self.render_state.cam_y) / scale;
        let mut best: Option<(u8, f32, String)> = None;
        for f in &self.fixtures {
            for h in f.handles.iter().filter(|h| h.active(f.selected, f.edit_mode)) {
                let (prio, r) = if h.role == "midpoint" { (1u8, 8.0 / scale) } else { (0u8, 10.0 / scale) };
                let d = (wx - h.x).powi(2) + (wy - h.y).powi(2);
                if d > r * r { continue; }
                let better = match &best {
                    None => true,
                    Some((bp, bd, _)) => prio < *bp || (prio == *bp && d < *bd),
                };
                if better { best = Some((prio, d, format!("{}\u{1f}{}", f.id, h.id))); }
            }
        }
        best.map(|(_, _, id)| id)
    }

    #[wasm_bindgen]
    pub fn marquee_select(&self, start_x: f32, start_y: f32, end_x: f32, end_y: f32) -> js_sys::Array {
        let ids = self.spatial_index.marquee_select(start_x, start_y, end_x, end_y);
        let arr = js_sys::Array::new();
        for id in ids {
            arr.push(&JsValue::from_str(&id));
        }
        arr
    }
}
