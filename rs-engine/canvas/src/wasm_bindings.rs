use std::collections::HashMap;
use wasm_bindgen::prelude::*;
use femtovg::{Canvas, renderer::OpenGl};
use crate::affine;
use crate::spatial::SpatialIndex;
use crate::types::{BodyPrimitive, FixtureCanvasData};
use crate::svg_render::{SvgCachedFixture, parse_svg};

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
    /// Derived per-layout data (draw bounds, instances) of `fixtures`.
    #[wasm_bindgen(skip)]
    pub scene: crate::scene::Scene,
    /// `scene` must be rebuilt before the next frame.
    #[wasm_bindgen(skip)]
    pub scene_stale: bool,
    /// Per-frame planning scratch.
    #[wasm_bindgen(skip)]
    pub planner: crate::frame::Planner,
    /// Plan of `prepare_frame`, consumed by `render_prepared`.
    #[wasm_bindgen(skip)]
    pub prepared: Option<crate::frame::FramePlan>,
    /// Record version of the last scene payload by key (known records are reused).
    #[wasm_bindgen(skip)]
    pub records: HashMap<u32, u32>,
    /// Record keys of the last scene payload in payload order.
    #[wasm_bindgen(skip)]
    pub payload_keys: Vec<u32>,
    /// Record key → index in `fixtures` (draw order). Rebuilt whenever
    /// `fixtures` is replaced or reordered (`load_fixtures`); in-place
    /// updates keep every index.
    #[wasm_bindgen(skip)]
    pub key_index: HashMap<u32, usize>,
    /// Record keys of the selected fixtures (`set_selected_keys`); applied
    /// to every record decoded from a scene payload.
    #[wasm_bindgen(skip)]
    pub selected_keys: std::collections::HashSet<u32>,
    /// Hit-test mirror that never draws (`set_hit_test_only`): no occlusion
    /// flags, spatial index updates deferred until the next query.
    #[wasm_bindgen(skip)]
    pub hit_test_only: bool,
    /// Deferred spatial updates (hit-test-only): the tree nodes of fixtures
    /// changed since the last query, as they are in the tree.
    #[wasm_bindgen(skip)]
    pub spatial_pending: Vec<crate::spatial::FixtureNode>,
    #[wasm_bindgen(skip)]
    pub spatial_pending_at: std::collections::HashSet<usize>,
    /// The spatial index must be rebuilt before the next query (hit-test-only).
    #[wasm_bindgen(skip)]
    pub spatial_stale: bool,
    /// Draw indices of fixtures with handles that can be active (selected
    /// or in edit mode; see `HandleData::active`), ascending. The handle
    /// hit test visits only these, so a pointer move costs O(selection).
    #[wasm_bindgen(skip)]
    pub handle_idx: Vec<usize>,
    /// DMX input buffer the host fills in place (`dmx_input`).
    #[wasm_bindgen(skip)]
    pub dmx_in: Vec<u8>,
    /// Instanced shape pass on femtovg's WebGL2 context.
    #[cfg(target_arch = "wasm32")]
    #[wasm_bindgen(skip)]
    pub gpu: Option<crate::gpu::GpuPass>,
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
            scene: crate::scene::Scene::default(),
            scene_stale: false,
            planner: crate::frame::Planner::default(),
            prepared: None,
            records: HashMap::new(),
            payload_keys: Vec::new(),
            key_index: HashMap::new(),
            selected_keys: std::collections::HashSet::new(),
            hit_test_only: false,
            spatial_pending: Vec::new(),
            spatial_pending_at: std::collections::HashSet::new(),
            spatial_stale: false,
            handle_idx: Vec::new(),
            dmx_in: Vec::new(),
            #[cfg(target_arch = "wasm32")]
            gpu: None,
        }
    }

    #[wasm_bindgen]
    pub fn init_gl(&mut self, html_canvas: web_sys::HtmlCanvasElement) -> Result<(), JsValue> {
        // WebGL only exists on wasm; native builds (unit tests) have no renderer.
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = html_canvas;
            Err(JsValue::from_str("init_gl is only available on wasm32"))
        }
        #[cfg(target_arch = "wasm32")]
        self.init_gl_wasm(html_canvas)
    }
}

impl WasmCanvas {
    /// WebGL renderer + femtovg canvas + label font (wasm only).
    #[cfg(target_arch = "wasm32")]
    fn init_gl_wasm(&mut self, html_canvas: web_sys::HtmlCanvasElement) -> Result<(), JsValue> {
        use wasm_bindgen::JsCast;
        let renderer = OpenGl::new_from_html_canvas(&html_canvas)
            .map_err(|e| JsValue::from_str(&format!("Failed to create OpenGl renderer: {:?}", e)))?;
        // The same WebGL2 context (getContext returns the existing one) for the instanced pass.
        let ctx = html_canvas.get_context("webgl2")?
            .ok_or_else(|| JsValue::from_str("WebGL2 context unavailable"))?
            .dyn_into::<web_sys::WebGl2RenderingContext>()?;
        let gpu = crate::gpu::GpuPass::new(ctx).map_err(|e| JsValue::from_str(&format!("Instanced pass failed: {e}")))?;

        let mut femto_canvas = Canvas::new(renderer)
            .map_err(|e| JsValue::from_str(&format!("Failed to create Femtovg Canvas: {:?}", e)))?;

        if let Ok(font_id) = femto_canvas.add_font_mem(include_bytes!("fonts/Roboto-Regular.ttf")) {
            self.render_state.font_id = Some(font_id);
        } else {
            eprintln!("[canvas] Failed to load font into canvas");
        }

        self.canvas = Some(femto_canvas);
        self.gpu = Some(gpu);
        // A new context needs every instance uploaded again.
        self.scene.realloc = true;
        Ok(())
    }
}

#[wasm_bindgen]
impl WasmCanvas {
    /// Replaces the fixture list from a JSON array of `FixtureCanvasData`
    /// (small embedded views, e.g. the version preview).
    #[wasm_bindgen]
    pub fn sync_fixtures(&mut self, serialized_fixtures: &str) -> Result<(), JsValue> {
        let fixtures: Vec<FixtureCanvasData> = serde_json::from_str(serialized_fixtures)
            .map_err(|e| JsValue::from_str(&format!("Failed to parse fixtures: {}", e)))?;
        self.records.clear();
        self.payload_keys.clear();
        self.selected_keys.clear();
        self.load_fixtures(fixtures);
        Ok(())
    }

    /// Replaces the fixture list from the compact scene payload of
    /// `canvas-scene-encoder.ts`; records equal to the previous payload's
    /// are reused without decoding.
    #[wasm_bindgen]
    pub fn sync_scene(&mut self, payload: &[u8]) -> Result<(), JsValue> {
        self.apply_scene(payload).map_err(|e| JsValue::from_str(&e))
    }

    /// Applies only the changed records of a scene: same layout as
    /// `sync_scene` ('PMC1', count, {key, version, length, record}*), but
    /// every key must be in the current scene (same fixture set, same
    /// payload order). Leaves the canvas exactly as a `sync_scene` with the
    /// complete payload (all other records unchanged) would. Errors (scene
    /// unchanged) on a malformed payload, an unknown or repeated key, or a
    /// scene not loaded through `sync_scene`.
    #[wasm_bindgen]
    pub fn patch_scene(&mut self, payload: &[u8]) -> Result<(), JsValue> {
        self.apply_patch(payload).map_err(|e| JsValue::from_str(&e))
    }

    /// Moves records of the current scene: 'PMM1', count, {key, version,
    /// worldX, worldY}* (`scene_codec::split_moves`). Each record becomes
    /// its current one with only the world position replaced, known as the
    /// new version from now on — exactly what a `patch_scene` with the
    /// re-encoded records would leave. Errors (scene unchanged) on a
    /// malformed payload or an unknown or repeated key.
    #[wasm_bindgen]
    pub fn move_scene(&mut self, payload: &[u8]) -> Result<(), JsValue> {
        self.apply_moves(payload).map_err(|e| JsValue::from_str(&e))
    }

    /// Selection by record key (scenes of `sync_scene`): `reset` clears the
    /// whole selection first, then `removed` keys are deselected and
    /// `added` keys selected. Costs O(keys given + selection cleared);
    /// only the ring paint of the fixtures whose flag changed is rewritten.
    #[wasm_bindgen]
    pub fn set_selected_keys(&mut self, added: &[u32], removed: &[u32], reset: bool) {
        self.apply_selected_keys(added, removed, reset);
    }

    /// Marks this canvas as a hit-test mirror that never draws: occlusion
    /// flags (drawing only) are not computed and spatial index updates wait
    /// for the next hit test / marquee (a drag moves without queries).
    #[wasm_bindgen]
    pub fn set_hit_test_only(&mut self, on: bool) {
        self.hit_test_only = on;
        self.flush_spatial();
    }
}

// ── Pure (non-wasm) helpers, also used by native unit tests ────────────────

impl WasmCanvas {
    /// Applies a scene payload (see `sync_scene`). Leaves the canvas
    /// unchanged when the payload is malformed.
    pub fn apply_scene(&mut self, payload: &[u8]) -> Result<(), String> {
        let parts = crate::scene_codec::split(payload)?;
        // Decode new records first, so an error keeps the current scene.
        let mut decoded: Vec<Option<FixtureCanvasData>> = Vec::with_capacity(parts.len());
        for p in &parts {
            let known = self.records.get(&p.key) == Some(&p.version);
            if p.reference && !known {
                return Err(format!("sync_scene: reference to unknown record {}", p.key));
            }
            decoded.push(if known { None } else {
                let mut f = crate::scene_codec::decode_record(p.bytes)?;
                f.key = p.key;
                f.selected = self.selected_keys.contains(&p.key);
                Some(f)
            });
        }
        let keys: Vec<u32> = parts.iter().map(|p| p.key).collect();
        self.records = parts.iter().map(|p| (p.key, p.version)).collect();
        // Drag fast path: same fixtures in the same payload order.
        if keys == self.payload_keys && self.fixtures.len() == keys.len() {
            let targets: Option<Vec<usize>> = keys.iter().zip(&decoded)
                .filter_map(|(key, fresh)| fresh.as_ref().map(|f| (key, f)))
                .map(|(key, f)| self.key_index.get(key).copied().filter(|&i| self.fits_in_place(i, f)))
                .collect();
            if let Some(targets) = targets {
                let changes = targets.into_iter().zip(decoded.into_iter().flatten()).collect();
                self.update_in_place(changes);
                return Ok(());
            }
        }
        // Previous fixtures by draw index (found through `key_index`): no
        // hashing or moving of every fixture into a map.
        let mut old: Vec<Option<FixtureCanvasData>> = self.fixtures.drain(..).map(Some).collect();
        let mut list = Vec::with_capacity(parts.len());
        for (p, fresh) in parts.iter().zip(decoded) {
            let f = match fresh {
                Some(f) => f,
                // Known record: its fixture is in the previous list (decode if it went missing).
                None => match self.key_index.get(&p.key).and_then(|&i| old.get_mut(i)).and_then(Option::take).filter(|f| f.key == p.key) {
                    Some(f) => f,
                    None => {
                        let mut f = crate::scene_codec::decode_record(p.bytes)?;
                        f.key = p.key;
                        f.selected = self.selected_keys.contains(&p.key);
                        f
                    }
                },
            };
            list.push(f);
        }
        self.payload_keys = keys;
        self.load_fixtures(list);
        Ok(())
    }

    /// Applies a payload of changed records only (see `patch_scene`).
    /// Costs O(changed · log n) when the in-place path applies; otherwise
    /// (depth / id / svg changed) the fixture list is rebuilt like
    /// `apply_scene` does.
    pub fn apply_patch(&mut self, payload: &[u8]) -> Result<(), String> {
        let parts = crate::scene_codec::split(payload)?;
        // A patch needs the key → fixture bijection of a `sync_scene` scene.
        if self.key_index.len() != self.payload_keys.len() || self.fixtures.len() != self.payload_keys.len() {
            return Err("patch_scene needs a scene loaded by sync_scene with unique keys".into());
        }
        // Validate and decode everything first, so an error keeps the current scene.
        let mut seen = std::collections::HashSet::with_capacity(parts.len());
        let mut changes: Vec<(usize, FixtureCanvasData)> = Vec::with_capacity(parts.len());
        for p in &parts {
            let Some(&i) = self.key_index.get(&p.key) else {
                return Err(format!("patch_scene: unknown key {}", p.key));
            };
            if !seen.insert(p.key) { return Err(format!("patch_scene: key {} repeated", p.key)); }
            // Same version = same content: reused, exactly like `apply_scene`.
            if self.records.get(&p.key) == Some(&p.version) { continue; }
            if p.reference { return Err(format!("patch_scene: reference to unknown record {}", p.key)); }
            let mut f = crate::scene_codec::decode_record(p.bytes)?;
            f.key = p.key;
            f.selected = self.selected_keys.contains(&p.key);
            changes.push((i, f));
        }
        for p in &parts { self.records.insert(p.key, p.version); }
        if changes.iter().all(|(i, f)| self.fits_in_place(*i, f)) {
            self.update_in_place(changes);
            return Ok(());
        }
        // Full rebuild from the current fixtures (payload order) with the changed ones replaced.
        let mut slots: Vec<Option<FixtureCanvasData>> = self.fixtures.drain(..).map(Some).collect();
        for (i, f) in changes { slots[i] = Some(f); }
        let list: Vec<FixtureCanvasData> = self.payload_keys.iter()
            .filter_map(|k| slots[self.key_index[k]].take())
            .collect();
        self.load_fixtures(list);
        Ok(())
    }

    /// In-place updates of more than 1/`BULK_UPDATE_DIVISOR` of the fixtures
    /// rebuild the spatial index and occlusion in bulk (same result).
    const BULK_UPDATE_DIVISOR: usize = 8;

    /// True when fixture `i` can be replaced by `f` in place: same depth,
    /// id and SVG keep the draw order and the SVG cache valid.
    fn fits_in_place(&self, i: usize, f: &FixtureCanvasData) -> bool {
        let old = &self.fixtures[i];
        f.depth == old.depth && f.id == old.id && f.svg == old.svg
    }

    /// Replaces fixtures in place (`(draw index, new fixture)`, each
    /// fitting per `fits_in_place`) and updates only their derived data:
    /// spatial index entries, the occlusion flags that can change, their
    /// instances and the scene layout. O(changed · log n) plus the
    /// fixtures near the changed ones.
    fn update_in_place(&mut self, changes: Vec<(usize, FixtureCanvasData)>) {
        if changes.is_empty() { return; }
        let (ww, wh) = (self.render_state.world_w, self.render_state.world_h);
        let mut changed = Vec::with_capacity(changes.len());
        let mut previous = Vec::with_capacity(changes.len());
        for (i, mut f) in changes {
            f.remote_selection_color = self.remote_selection_colors.get(&f.id).copied();
            f.effect_role = self.effect_roles.get(&f.id).copied().unwrap_or_default();
            previous.push(crate::spatial::FixtureNode::of(i, &self.fixtures[i], ww, wh));
            self.fixtures[i] = f;
            changed.push(i);
        }
        self.refresh_changed(changed, previous);
    }

    /// Applies a move payload (see `move_scene`): positions written in
    /// place, then the derived data of the moved fixtures is updated like
    /// `update_in_place` does. Validates everything first.
    pub fn apply_moves(&mut self, payload: &[u8]) -> Result<(), String> {
        let moves = crate::scene_codec::split_moves(payload)?;
        if self.key_index.len() != self.payload_keys.len() || self.fixtures.len() != self.payload_keys.len() {
            return Err("move_scene needs a scene loaded by sync_scene with unique keys".into());
        }
        let mut targets = Vec::with_capacity(moves.len());
        let mut seen = std::collections::HashSet::with_capacity(moves.len());
        for m in &moves {
            let Some(&i) = self.key_index.get(&m.key) else {
                return Err(format!("move_scene: unknown key {}", m.key));
            };
            if !seen.insert(m.key) { return Err(format!("move_scene: key {} repeated", m.key)); }
            targets.push(i);
        }
        if moves.is_empty() { return Ok(()); }
        let (ww, wh) = (self.render_state.world_w, self.render_state.world_h);
        let mut previous = Vec::with_capacity(moves.len());
        for (m, &i) in moves.iter().zip(&targets) {
            self.records.insert(m.key, m.version);
            previous.push(crate::spatial::FixtureNode::of(i, &self.fixtures[i], ww, wh));
            let f = &mut self.fixtures[i];
            f.world_x = m.world_x;
            f.world_y = m.world_y;
        }
        self.refresh_changed(targets, previous);
        Ok(())
    }

    /// Before a query of the hit-test mirror: rebuilds a stale tree, and
    /// folds deferred updates into it once they exceed 1/`BULK_UPDATE_DIVISOR`
    /// of the fixtures (fewer are answered from their current nodes).
    pub fn prepare_queries(&mut self) {
        if self.spatial_stale || self.spatial_pending.len().saturating_mul(Self::BULK_UPDATE_DIVISOR) > self.fixtures.len() {
            self.flush_spatial();
        }
    }

    /// Applies deferred spatial updates (hit-test-only mirror): one bulk
    /// rebuild when stale or many fixtures changed, else per-node replace.
    pub fn flush_spatial(&mut self) {
        let (ww, wh) = (self.render_state.world_w, self.render_state.world_h);
        let many = self.spatial_pending.len().saturating_mul(Self::BULK_UPDATE_DIVISOR) > self.fixtures.len();
        if self.spatial_stale || many
            || (!self.spatial_pending.is_empty() && self.spatial_index.replace(&self.spatial_pending, &self.fixtures, ww, wh).is_none()) {
            self.spatial_index.rebuild(&self.fixtures, ww, wh);
        }
        self.spatial_stale = false;
        self.spatial_pending.clear();
        self.spatial_pending_at.clear();
    }

    /// True when fixture `i` may have an active handle (member of `handle_idx`).
    fn handles_may_be_active(&self, i: usize) -> bool {
        let f = &self.fixtures[i];
        !f.handles.is_empty() && (f.selected || f.edit_mode)
    }

    /// Keeps `handle_idx` in step after fixtures `changed` were replaced,
    /// moved or (de)selected in place: each one joins or leaves it
    /// (a full recount when many changed).
    fn update_query_indices(&mut self, changed: &[usize]) {
        if changed.len().saturating_mul(Self::BULK_UPDATE_DIVISOR) > self.fixtures.len() {
            self.rebuild_query_indices();
            return;
        }
        for &i in changed {
            let want = self.handles_may_be_active(i);
            match (self.handle_idx.binary_search(&i), want) {
                (Ok(at), false) => { self.handle_idx.remove(at); }
                (Err(at), true) => self.handle_idx.insert(at, i),
                _ => {}
            }
        }
    }

    /// Recounts `handle_idx` over all fixtures.
    pub(crate) fn rebuild_query_indices(&mut self) {
        self.handle_idx = (0..self.fixtures.len()).filter(|&i| self.handles_may_be_active(i)).collect();
    }

    /// Selection by record key (see `set_selected_keys`).
    pub fn apply_selected_keys(&mut self, added: &[u32], removed: &[u32], reset: bool) {
        let mut touched = Vec::new();
        let mut set = |fixtures: &mut Vec<FixtureCanvasData>, key_index: &HashMap<u32, usize>, k: u32, on: bool| {
            if let Some(&i) = key_index.get(&k) {
                if fixtures[i].selected != on {
                    fixtures[i].selected = on;
                    touched.push(i);
                }
            }
        };
        if reset {
            for k in std::mem::take(&mut self.selected_keys) { set(&mut self.fixtures, &self.key_index, k, false); }
        }
        for &k in removed {
            if self.selected_keys.remove(&k) { set(&mut self.fixtures, &self.key_index, k, false); }
        }
        for &k in added {
            if self.selected_keys.insert(k) { set(&mut self.fixtures, &self.key_index, k, true); }
        }
        // Selected fixtures' anchor handles become hit-testable (or stop being).
        self.update_query_indices(&touched);
        if !self.scene_stale && !touched.is_empty() {
            self.scene.refresh_rings_of(&self.fixtures, &touched);
        }
    }

    /// Updates the derived data of fixtures replaced or moved in place
    /// (`changed` draw indices, `previous` their former spatial nodes):
    /// spatial index entries, the occlusion flags that can change, their
    /// instances and the scene layout. O(changed · log n) plus the
    /// fixtures near the changed ones.
    fn refresh_changed(&mut self, changed: Vec<usize>, previous: Vec<crate::spatial::FixtureNode>) {
        self.update_query_indices(&changed);
        if self.hit_test_only {
            // Mirror: the tree catches up at the next query; no occlusion, no scene.
            if !self.spatial_stale {
                for (i, node) in changed.into_iter().zip(previous) {
                    if self.spatial_pending_at.insert(i) { self.spatial_pending.push(node); }
                }
            }
            self.prepared = None;
            return;
        }
        let (ww, wh) = (self.render_state.world_w, self.render_state.world_h);
        // Many changed fixtures (e.g. a select-all): one bulk rebuild and a
        // full occlusion pass beat per-node tree updates and envelope queries.
        let bulk = changed.len().saturating_mul(Self::BULK_UPDATE_DIVISOR) > self.fixtures.len();
        let occlusion_changed = if bulk {
            self.spatial_index.rebuild(&self.fixtures, ww, wh);
            self.update_occlusion()
        } else { match self.spatial_index.replace(&previous, &self.fixtures, ww, wh) {
            Some(envelopes) => {
                // A flag can only change for the changed fixtures and for
                // fixtures whose center lies in an old or new envelope of a
                // changed one (hits_at only sees nodes whose envelope holds
                // the center; depths and all other nodes are unchanged).
                let mut recheck = changed.clone();
                for env in &envelopes {
                    recheck.extend(self.spatial_index.centers_in(env));
                }
                recheck.sort_unstable();
                recheck.dedup();
                self.update_occlusion_of(&recheck)
            }
            None => {
                // Tree could not be updated (non-finite coordinates): full pass.
                self.spatial_index.rebuild(&self.fixtures, ww, wh);
                self.update_occlusion()
            }
        } };
        if self.scene_stale {
            // Nothing built yet (no frame since the last rebuild): stays stale.
        } else if self.scene.update(&self.fixtures, &changed, self.render_state.world()) {
            // Occlusion of other fixtures may have changed too (ring / body dimming).
            let mut sorted = changed.clone();
            sorted.sort_unstable();
            for &i in &occlusion_changed {
                if sorted.binary_search(&i).is_err() { self.scene.rewrite(i, &self.fixtures[i], self.render_state.world()); }
            }
        } else {
            // Instance layout changed (e.g. another beam count): rebuild everything.
            self.rebuild_scene();
        }
        self.prepared = None;
    }

    /// Writes the frame's colours and draws it (WebGL only).
    fn render(&mut self, plan: crate::frame::FramePlan, dmx: &[u8], elapsed_ms: f64) {
        let t_sec = elapsed_ms / 1000.0;
        crate::render::update_colors(&mut self.scene, &self.fixtures, &plan, dmx, t_sec);
        #[cfg(target_arch = "wasm32")]
        if let (Some(canvas), Some(gpu)) = (&mut self.canvas, &mut self.gpu) {
            let input = crate::render::FrameInput {
                state: &self.render_state,
                fixtures: &self.fixtures,
                svg_cache: &self.svg_cache,
                dmx,
                t_sec,
            };
            crate::render::draw_frame(canvas, gpu, &mut self.scene, &mut self.planner, &plan, &input);
        }
        #[cfg(not(target_arch = "wasm32"))]
        let _ = plan;
    }

    /// Replaces the fixture list: depth sort (far → near = draw order; stable,
    /// so equal depths keep the payload order), SVG cache, spatial index and
    /// occlusion flags.
    pub fn load_fixtures(&mut self, mut fixtures: Vec<FixtureCanvasData>) {
        // Stable sort far → near: the permutation is sorted (indices, not the
        // large fixture structs), and skipped when the list is in order already.
        let far_first = |a: &FixtureCanvasData, b: &FixtureCanvasData| b.depth.partial_cmp(&a.depth).unwrap_or(std::cmp::Ordering::Equal);
        if !fixtures.windows(2).all(|w| far_first(&w[0], &w[1]) != std::cmp::Ordering::Greater) {
            let mut order: Vec<usize> = (0..fixtures.len()).collect();
            order.sort_by(|&a, &b| far_first(&fixtures[a], &fixtures[b]));
            let mut slots: Vec<Option<FixtureCanvasData>> = fixtures.into_iter().map(Some).collect();
            fixtures = order.into_iter().map(|i| slots[i].take().expect("permutation")).collect();
        }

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
        self.key_index = self.fixtures.iter().enumerate().map(|(i, f)| (f.key, i)).collect();
        // Reapply remote selection colors (lost during deserialization since field is #[serde(skip)])
        for f in &mut self.fixtures {
            f.remote_selection_color = self.remote_selection_colors.get(&f.id).copied();
            f.effect_role = self.effect_roles.get(&f.id).copied().unwrap_or_default();
        }
        self.rebuild_query_indices();
        self.spatial_pending.clear();
        self.spatial_pending_at.clear();
        if self.hit_test_only {
            // Mirror: rebuilt at the next query, no occlusion (drawing only).
            self.spatial_stale = true;
        } else {
            self.spatial_index.rebuild(
                &self.fixtures,
                self.render_state.world_w,
                self.render_state.world_h,
            );
            let _ = self.update_occlusion();
        }
        self.rebuild_scene();
    }

    /// Marks the derived per-layout data stale (after fixtures or world
    /// changed). It is rebuilt on the next frame, so a canvas that never
    /// draws (the main-thread hit-test mirror) never builds it.
    fn rebuild_scene(&mut self) {
        self.scene = crate::scene::Scene::default();
        self.scene_stale = true;
        self.prepared = None;
    }

    /// Builds the derived per-layout data if it is stale.
    pub(crate) fn ensure_scene(&mut self) {
        if !self.scene_stale { return; }
        self.scene = crate::scene::Scene::build(&self.fixtures, self.render_state.world());
        self.scene_stale = false;
    }

    /// True when the center of fixture `i` lies on a nearer fixture's body
    /// (simple occlusion heuristic; only the body is dimmed when drawing).
    fn occluded_at(&self, i: usize) -> bool {
        let (ww, wh) = (self.render_state.world_w, self.render_state.world_h);
        let f = &self.fixtures[i];
        let (cx, cy) = (f.world_x * ww, f.world_y * wh);
        self.spatial_index.hits_at(cx, cy).into_iter().any(|n| {
            if n.index == i || n.depth >= f.depth - crate::spatial::DEPTH_EPS { return false; }
            let other = &self.fixtures[n.index];
            // Kind fixtures: their AABB is loose (bent strips), test the body.
            !other.is_kind() || kind_hit(other, cx, cy, 0.0)
        })
    }

    /// Recomputes the occlusion flag of every fixture. Returns the indices
    /// whose flag changed.
    fn update_occlusion(&mut self) -> Vec<usize> {
        let all: Vec<usize> = (0..self.fixtures.len()).collect();
        self.update_occlusion_of(&all)
    }

    /// Recomputes the occlusion flags of the fixtures at `indices`
    /// (ascending, unique). Returns those whose flag changed.
    fn update_occlusion_of(&mut self, indices: &[usize]) -> Vec<usize> {
        let flags: Vec<bool> = indices.iter().map(|&i| self.occluded_at(i)).collect();
        let mut changed = Vec::new();
        for (&i, occluded) in indices.iter().zip(flags) {
            let f = &mut self.fixtures[i];
            if f.occluded != occluded { changed.push(i); }
            f.occluded = occluded;
        }
        changed
    }

    /// Ids of all fixtures under a viewport point, near → far. Kind fixtures
    /// are tested precisely against body and emitters (their AABB alone
    /// would hit between strip bends).
    pub fn hit_stack(&self, vx: f32, vy: f32) -> Vec<String> {
        let scale = self.render_state.scale;
        let wx = (vx - self.render_state.cam_x) / scale;
        let wy = (vy - self.render_state.cam_y) / scale;
        let hit_dist = (8.0 / scale).max(2.0);
        let keep = |i: usize| {
            let f = &self.fixtures[i];
            !f.is_kind() || kind_hit(f, wx, wy, hit_dist)
        };
        if !self.spatial_pending_at.is_empty() {
            // Deferred updates (hit-test mirror): stale tree nodes replaced by the current ones.
            let fresh = self.pending_nodes();
            return self.spatial_index.hits_at_with(wx, wy, &self.spatial_pending_at, &fresh).into_iter()
                .filter(|n| keep(n.index))
                .map(|n| self.fixtures[n.index].id.clone())
                .collect();
        }
        self.spatial_index.hits_at(wx, wy).into_iter()
            .filter(|n| keep(n.index))
            .map(|n| self.fixtures[n.index].id.clone())
            .collect()
    }

    /// Current tree nodes of the fixtures with deferred spatial updates.
    fn pending_nodes(&self) -> Vec<crate::spatial::FixtureNode> {
        let (ww, wh) = (self.render_state.world_w, self.render_state.world_h);
        self.spatial_pending_at.iter().map(|&i| crate::spatial::FixtureNode::of(i, &self.fixtures[i], ww, wh)).collect()
    }

    /// Draw indices (ascending) of the fixtures whose tree envelope (the
    /// bounds of the transformed body) intersects the world rectangle;
    /// deferred updates of the hit-test mirror are taken into account.
    fn indices_in_rect(&self, start_x: f32, start_y: f32, end_x: f32, end_y: f32) -> Vec<usize> {
        if self.spatial_pending_at.is_empty() {
            self.spatial_index.marquee_select(start_x, start_y, end_x, end_y)
        } else {
            self.spatial_index.marquee_select_with(start_x, start_y, end_x, end_y, &self.spatial_pending_at, &self.pending_nodes())
        }
    }

    /// Ids of the fixtures whose transformed bounds intersect the world
    /// rectangle, in draw order (see `marquee_select`).
    pub fn marquee_ids(&self, start_x: f32, start_y: f32, end_x: f32, end_y: f32) -> Vec<String> {
        self.indices_in_rect(start_x, start_y, end_x, end_y).into_iter()
            .map(|i| self.fixtures[i].id.clone())
            .collect()
    }

    /// Rotation corner under a viewport point (see `hit_test_rotation_zone`).
    /// Only fixtures whose bounds lie near the point are tested (spatial
    /// index): O(log n + nearby fixtures) per pointer move.
    pub fn rotation_zone_at(&self, vx: f32, vy: f32) -> Option<String> {
        let scale = self.render_state.scale;
        let wx = (vx - self.render_state.cam_x) / scale;
        let wy = (vy - self.render_state.cam_y) / scale;
        let hit_r = 8.0 / scale;
        let margin = 6.0 / scale;
        // Every corner zone lies within (margin + hit_r) · (|a| + |c|) ≤
        // √2 · (margin + hit_r) of the fixture's envelope (projected case:
        // margin + hit_r); twice that plus a pixel leaves room for rounding.
        let pad = 2.0 * (margin + hit_r) + 1.0;
        let near = self.indices_in_rect(wx - pad, wy - pad, wx + pad, wy + pad);
        // Nearest fixtures first (the list is drawn far → near).
        near.into_iter().rev()
            .map(|i| &self.fixtures[i])
            .find(|f| rotation_corner_hit(f, wx, wy, hit_r, margin, self.render_state.world_w, self.render_state.world_h))
            .map(|f| f.id.clone())
    }
}

/// True when the world point lies on a rotation corner of the fixture.
/// Only classic multi-beam fixtures have corners (kind fixtures expose
/// their own handles instead).
fn rotation_corner_hit(fixture: &FixtureCanvasData, wx: f32, wy: f32, hit_r: f32, margin: f32, world_w: f32, world_h: f32) -> bool {
    if fixture.beams.len() < 2 || fixture.is_kind() { return false; }
    let fx = fixture.world_x * world_w;
    let fy = fixture.world_y * world_h;
    let (hw, hh) = fixture.half_size();
    let m = fixture.matrix(affine::MIN_HALF_EXTENT);
    let dx = wx - fx;
    let dy = wy - fy;
    if affine::is_rotation(&m) {
        // Plain rotation (top view without tilt): corners of the
        // rotated body in its local frame.
        let Some((lx, ly)) = affine::inverse_apply(&m, dx, dy) else { return false };
        let corners = [
            (-hw - margin, -hh - margin),
            ( hw + margin, -hh - margin),
            (-hw - margin,  hh + margin),
            ( hw + margin,  hh + margin),
        ];
        corners.iter().any(|(cx, cy)| (lx - cx).abs() <= hit_r && (ly - cy).abs() <= hit_r)
    } else {
        // Projected (skewed / foreshortened) body: corners of its
        // screen-aligned bounds, so rotation works in every face.
        let (ex, ey) = affine::rect_half_extents(&m, hw, hh);
        let (ex, ey) = (ex + margin, ey + margin);
        let corners = [(-ex, -ey), (ex, -ey), (-ex, ey), (ex, ey)];
        corners.iter().any(|(cx, cy)| (dx - cx).abs() <= hit_r && (dy - cy).abs() <= hit_r)
    }
}

#[wasm_bindgen]
impl WasmCanvas {

    /// Update selection state without a full R-Tree rebuild.
    #[wasm_bindgen]
    pub fn set_selected(&mut self, ids: js_sys::Array) {
        let id_set: std::collections::HashSet<String> =
            ids.iter().filter_map(|v| v.as_string()).collect();
        for f in &mut self.fixtures {
            f.selected = id_set.contains(&f.id);
        }
        // Keyed scenes keep the key set in step (decoded records read it).
        self.selected_keys = self.fixtures.iter().filter(|f| f.selected && f.key != 0).map(|f| f.key).collect();
        self.rebuild_query_indices();
        self.scene.refresh_rings(&self.fixtures);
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
        self.scene.refresh_rings(&self.fixtures);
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
        self.scene.refresh_rings(&self.fixtures);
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
        // Called every animation frame: only a real change rebuilds the layout data.
        if self.render_state.world_w == w && self.render_state.world_h == h { return; }
        self.render_state.world_w = w;
        self.render_state.world_h = h;
        if !self.fixtures.is_empty() {
            if self.hit_test_only {
                self.spatial_pending.clear();
                self.spatial_pending_at.clear();
                self.spatial_stale = true;
            } else {
                self.spatial_index.rebuild(&self.fixtures, w, h);
                let _ = self.update_occlusion();
            }
            self.rebuild_scene();
        }
    }

    /// View face of the canvas (top 0, bottom 1, front 2, back 3, left 4,
    /// right 5). Side faces draw a ground line at world y = 0.
    #[wasm_bindgen]
    pub fn set_face(&mut self, face_id: u8) {
        self.render_state.face = face_id;
    }

    /// Fixture names at every zoom level (true) or only when zoomed in (false, default).
    #[wasm_bindgen]
    pub fn set_always_labels(&mut self, on: bool) {
        self.render_state.always_labels = on;
    }

    #[wasm_bindgen]
    pub fn set_marquee(&mut self, is_active: bool, sx: f32, sy: f32, ex: f32, ey: f32) {
        self.render_state.is_marquee = is_active;
        self.render_state.marquee_sx = sx;
        self.render_state.marquee_sy = sy;
        self.render_state.marquee_ex = ex;
        self.render_state.marquee_ey = ey;
    }

    /// Draws one frame with the given DMX buffer (copied in by wasm-bindgen).
    #[wasm_bindgen]
    pub fn draw(&mut self, dmx_buffer: &[u8], elapsed_ms: f64) {
        self.ensure_scene();
        let plan = crate::render::prepare_frame(&mut self.planner, &mut self.scene, &self.fixtures, &self.render_state);
        self.render(plan, dmx_buffer, elapsed_ms);
    }

    /// First half of a frame without copying the whole DMX buffer: plans
    /// the frame for the current camera and returns the DMX range
    /// `[lo, hi)` the visible fixtures read. The host copies that range
    /// into `dmx_input()` and calls `render_prepared`.
    #[wasm_bindgen]
    pub fn prepare_frame(&mut self) -> Vec<u32> {
        self.ensure_scene();
        let plan = crate::render::prepare_frame(&mut self.planner, &mut self.scene, &self.fixtures, &self.render_state);
        let (lo, hi) = crate::render::dmx_range(&self.scene, &plan);
        self.prepared = Some(plan);
        vec![lo, hi]
    }

    /// View of the canvas's own DMX buffer (resized to `len`), filled in
    /// place by the host. Re-fetch it every frame: a memory growth detaches it.
    #[wasm_bindgen]
    pub fn dmx_input(&mut self, len: usize) -> js_sys::Uint8Array {
        if self.dmx_in.len() != len { self.dmx_in.resize(len, 0); }
        // SAFETY: the view is used synchronously by the host before any
        // further call into this module could reallocate the buffer.
        unsafe { js_sys::Uint8Array::view(&self.dmx_in) }
    }

    /// Second half of a frame: draws the plan of `prepare_frame` with the
    /// DMX buffer filled through `dmx_input` (no-op without a plan).
    #[wasm_bindgen]
    pub fn render_prepared(&mut self, elapsed_ms: f64) {
        let Some(plan) = self.prepared.take() else { return };
        let dmx = std::mem::take(&mut self.dmx_in);
        self.render(plan, &dmx, elapsed_ms);
        self.dmx_in = dmx;
    }

    /// Hit test in viewport space: the nearest fixture under the point
    /// (smallest depth), or undefined.
    #[wasm_bindgen]
    pub fn hit_test(&mut self, vx: f32, vy: f32) -> Option<String> {
        self.prepare_queries();
        self.hit_stack(vx, vy).into_iter().next()
    }

    /// All fixture ids under a viewport point, sorted near → far (smallest
    /// depth first; equal depths: the one drawn on top first). Used to click
    /// through overlapping fixtures.
    #[wasm_bindgen]
    pub fn hit_test_stack(&mut self, vx: f32, vy: f32) -> js_sys::Array {
        self.prepare_queries();
        let arr = js_sys::Array::new();
        for id in self.hit_stack(vx, vy) {
            arr.push(&JsValue::from_str(&id));
        }
        arr
    }

    /// Returns fixture id if viewport point is over a rotation corner handle.
    /// Only multi-beam fixtures have rotation handles. Works in every view
    /// face (corners of the projected body bounds when it is not a plain
    /// rotation).
    #[wasm_bindgen]
    pub fn hit_test_rotation_zone(&mut self, vx: f32, vy: f32) -> Option<String> {
        self.prepare_queries();
        self.rotation_zone_at(vx, vy)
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
        // Only fixtures whose handles can be active (draw order, as a scan of
        // all fixtures: inactive handles never hit).
        for f in self.handle_idx.iter().map(|&i| &self.fixtures[i]) {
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
    pub fn marquee_select(&mut self, start_x: f32, start_y: f32, end_x: f32, end_y: f32) -> js_sys::Array {
        self.prepare_queries();
        let arr = js_sys::Array::new();
        for id in self.marquee_ids(start_x, start_y, end_x, end_y) {
            arr.push(&JsValue::from_str(&id));
        }
        arr
    }
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// Canvas with world 1000 × 1000 and an identity camera.
    fn canvas_with(json: &str) -> WasmCanvas {
        let mut c = WasmCanvas::new();
        c.render_state.world_w = 1000.0;
        c.render_state.world_h = 1000.0;
        c.load_fixtures(serde_json::from_str(json).unwrap());
        c
    }

    /// One classic fixture (identity matrix) as JSON.
    fn fx(id: &str, x: f32, depth: f32) -> String {
        format!(r#"{{"id":"{id}","name":"","worldX":{},"worldY":0.5,"width":1,"height":1,"transform":[1,0,0,1],"depth":{depth},"svg":null,"channelStart":0}}"#, x / 1000.0)
    }

    #[test]
    fn sorts_far_to_near_and_flags_occlusion() {
        let json = format!("[{},{},{}]", fx("near", 500.0, -1.0), fx("far", 505.0, 1.0), fx("alone", 900.0, 2.0));
        let c = canvas_with(&json);
        let order: Vec<&str> = c.fixtures.iter().map(|f| f.id.as_str()).collect();
        assert_eq!(order, ["alone", "far", "near"]);
        let occ: Vec<bool> = c.fixtures.iter().map(|f| f.occluded).collect();
        assert_eq!(occ, [false, true, false]);
        assert_eq!(c.hit_stack(502.0, 500.0), ["near", "far"]);
    }

    #[test]
    fn equal_depths_keep_payload_order_without_occlusion() {
        let json = format!("[{},{}]", fx("a", 500.0, 0.0), fx("b", 505.0, 0.0));
        let c = canvas_with(&json);
        let order: Vec<&str> = c.fixtures.iter().map(|f| f.id.as_str()).collect();
        assert_eq!(order, ["a", "b"]);
        assert!(c.fixtures.iter().all(|f| !f.occluded));
    }

    #[test]
    fn scene_payload_reuses_unchanged_records() {
        use crate::scene_codec::tests::{payload, record};
        let head = |id: &str, x: f32| format!(r#"{{"id":"{id}","name":"","worldX":{x},"worldY":0.5,"width":1,"height":1,"svg":null,"channelStart":0}}"#);
        let mut c = WasmCanvas::new();
        c.render_state.world_w = 1000.0;
        c.render_state.world_h = 1000.0;
        let a = record(&head("a", 0.2), &[(0.0, 0.0, &[(0, [255, 0, 0])])]);
        let b = record(&head("b", 0.6), &[]);
        c.apply_scene(&payload(&[(1, a.clone()), (2, b)])).unwrap();
        assert_eq!(c.hit_stack(200.0, 500.0), ["a"]);
        // Move b only; a is reused, b decoded again.
        let b2 = record(&head("b", 0.8), &[]);
        c.apply_scene(&payload(&[(1, a), (2, b2)])).unwrap();
        assert_eq!(c.hit_stack(800.0, 500.0), ["b"]);
        assert!(c.hit_stack(600.0, 500.0).is_empty());
        assert_eq!(c.fixtures[0].beams[0].color_channels[0].r, 255);
        // A broken payload leaves the scene as it was.
        assert!(c.apply_scene(&[1, 2, 3]).is_err());
        assert_eq!(c.fixtures.len(), 2);
    }

    /// Timing of scene syncs at 333k heads (1959 matrices × 170 heads):
    /// `cargo test --release -- --ignored --nocapture sync_timing`.
    #[test]
    #[ignore]
    fn sync_timing() {
        use crate::scene_codec::tests::{payload, record};
        let make = |shift: f32| -> Vec<(u32, Vec<u8>)> {
            (0..1959u32).map(|i| {
                let x = 0.05 + (i % 45) as f32 * 0.02 + if i == 0 { shift } else { 0.0 };
                let y = 0.05 + (i / 45) as f32 * 0.02;
                let head = format!(r#"{{"id":"m{i}","name":"M","worldX":{x},"worldY":{y},"width":1.3,"height":2.3,"svg":null,"channelStart":0}}"#);
                let ch: Vec<[(u32, [u8; 3]); 3]> = (0..170u32).map(|h| {
                    let b = i * 512 + h * 3;
                    [(b, [255, 0, 0]), (b + 1, [0, 255, 0]), (b + 2, [0, 0, 255])]
                }).collect();
                let beams: Vec<(f32, f32, &[(u32, [u8; 3])])> = ch.iter().enumerate()
                    .map(|(h, c)| ((h % 10) as f32 / 10.0 - 0.45, (h / 10) as f32 / 17.0 - 0.47, &c[..])).collect();
                (i + 1, record(&head, &beams))
            }).collect()
        };
        let mut c = WasmCanvas::new();
        c.render_state.world_w = 3000.0;
        c.render_state.world_h = 3000.0;
        let p0 = payload(&make(0.0));
        let t = std::time::Instant::now();
        c.apply_scene(&p0).unwrap();
        println!("full sync {:.1} ms ({} MB)", t.elapsed().as_secs_f64() * 1e3, p0.len() / 1_000_000);
        let p1 = payload(&make(0.001));
        let t = std::time::Instant::now();
        c.apply_scene(&p1).unwrap();
        println!("one moved {:.1} ms", t.elapsed().as_secs_f64() * 1e3);
    }

    #[test]
    fn rotation_zone_on_projected_bounds() {
        // Two-beam bar squashed vertically (side view of a tilted bar).
        let json = r#"[{"id":"bar","name":"","worldX":0.5,"worldY":0.5,"width":2,"height":1,"transform":[1,0,0,0.5],"depth":0,"svg":null,"channelStart":0,
            "beams":[{"id":"1","localX":-0.25,"localY":0},{"id":"2","localX":0.25,"localY":0}]}]"#;
        let c = canvas_with(json);
        // Bounds half extents 36 × 9 plus 6 px margin → corner at (542, 515).
        assert_eq!(c.rotation_zone_at(542.0, 515.0).as_deref(), Some("bar"));
        assert_eq!(c.rotation_zone_at(500.0, 500.0), None);
    }
}
