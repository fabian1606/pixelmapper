//! Per-layout derived data of the fixture list: draw bounds (and their
//! R-tree for culling), label anchors, DMX spans and the instance buffers
//! of the instanced pass. Built once per `load_fixtures`, never per frame;
//! selection changes only rewrite ring colours.

use rstar::{AABB, RTree, RTreeObject};
use crate::affine::{self, MIN_HALF_EXTENT};
use crate::instances::{self, InstanceBuffers, LightLayout};
use crate::photometry::PhotoRefs;
use crate::types::{BodyPrimitive, FixtureCanvasData};

/// Derived, camera-independent data of one fixture (index = draw order).
#[derive(Debug, Clone)]
pub struct FixtureInfo {
    /// First instance and instance count in `Scene::inst`.
    pub inst_start: u32,
    pub inst_len: u32,
    /// World-pixel bounds of everything drawn in world units
    /// (min x, min y, max x, max y); screen-px extras come on top.
    pub aabb: [f32; 4],
    /// Label anchor in world px (centre x, lower edge y of the drawn shape).
    pub label_anchor: (f32, f32),
    /// `min_half` above which the fixture matrix gets widened (see `affine::collapse_threshold`).
    pub t_crit: f32,
    /// Effective regularization the instances were written with (0 = none).
    pub built_widening: f32,
    /// Smallest / largest DMX index the fixture reads (None without channels).
    pub dmx: Option<(u32, u32)>,
    /// Kind body (and its outline) drawn by the instanced pass.
    pub body_instanced: bool,
    /// Instanced body segments before the emitters (0 unless `body_instanced`).
    pub body_segs: u32,
    /// Start in `Scene::direct` of the per-beam R/G/B channel indices when
    /// every beam is a plain RGB pixel (u32::MAX otherwise).
    pub direct: u32,
    /// Number of indices at `direct`.
    pub direct_len: u32,
    /// Largest stretch of the fixture matrix (0 for kind fixtures, whose
    /// geometry is in world px); `Scene::max_stretch` is the maximum.
    pub stretch: f32,
}

/// Entry of the draw-bounds tree.
#[derive(Debug, Clone, PartialEq)]
pub struct BoundsNode {
    pub index: u32,
    pub env: AABB<[f32; 2]>,
}

impl RTreeObject for BoundsNode {
    type Envelope = AABB<[f32; 2]>;

    fn envelope(&self) -> Self::Envelope {
        self.env
    }
}

/// Derived data of the whole fixture list.
#[derive(Default)]
pub struct Scene {
    pub info: Vec<FixtureInfo>,
    /// Draw bounds of all fixtures (culling, overlap tests).
    pub tree: RTree<BoundsNode>,
    /// Union of all draw bounds.
    pub bounds: Option<[f32; 4]>,
    /// Instance buffers (world-space geometry + colours).
    pub inst: InstanceBuffers,
    /// Largest matrix stretch of any fixture: screen-px extras (rings,
    /// marks) drawn in the fixture frame grow with it.
    pub max_stretch: f32,
    /// DMX indices [r, g, b] per beam of plain RGB fixtures (fast colour path).
    pub direct: Vec<u32>,
    /// Instance ranges whose geometry / colours changed since the last upload.
    pub geom_dirty: Option<(usize, usize)>,
    pub color_dirty: Option<(usize, usize)>,
    /// Instance buffers were reallocated: upload everything.
    pub realloc: bool,
    /// Every draw bound in `info` is finite (incremental layout updates
    /// need it; otherwise `finish_layout` runs over everything).
    pub layout_finite: bool,
}

/// Widening actually applied for `min_half` (0 when the matrix stays as is).
pub fn effective_widening(t_crit: f32, min_half: f32) -> f32 {
    if min_half > t_crit { min_half } else { 0.0 }
}

/// `min_half` of the drawn matrix at a zoom level (collapsed fixtures stay ≥ 1.5 px thick).
pub fn draw_min_half(scale: f32) -> f32 {
    MIN_HALF_EXTENT.max(1.5 / scale)
}

/// Grows an optional range to include [lo, hi).
pub fn grow(range: &mut Option<(usize, usize)>, lo: usize, hi: usize) {
    if lo >= hi { return; }
    *range = Some(match *range {
        None => (lo, hi),
        Some((a, b)) => (a.min(lo), b.max(hi)),
    });
}

impl Scene {
    /// Builds all derived data. `fixtures` must be in draw order.
    pub fn build(fixtures: &[FixtureCanvasData], world: (f32, f32)) -> Scene {
        let mut scene = Scene { realloc: true, max_stretch: 1.0, ..Default::default() };
        for f in fixtures {
            let start = scene.inst.len();
            instances::push_fixture(&mut scene.inst, f, world, MIN_HALF_EXTENT);
            let info = fixture_info(f, world, start, scene.inst.len() - start, &mut scene.direct);
            scene.info.push(info);
        }
        scene.finish_layout();
        scene
    }

    /// Updates the fixtures at `changed` (same draw order, replaced in
    /// place) without touching the others. False when a changed fixture now
    /// needs a different number of instances (the caller rebuilds instead).
    /// Costs O(changed · log n): bounds tree, overall bounds and matrix
    /// stretch are updated incrementally (see `update_layout`).
    pub fn update(&mut self, fixtures: &[FixtureCanvasData], changed: &[usize], world: (f32, f32)) -> bool {
        if changed.iter().any(|&i| instances::instance_count(&fixtures[i]) as u32 != self.info[i].inst_len) {
            return false;
        }
        // Previous draw bounds and stretch of every changed fixture.
        let mut old = Vec::with_capacity(changed.len());
        for &i in changed {
            let f = &fixtures[i];
            old.push((i, self.info[i].aabb, self.info[i].stretch));
            let (start, len) = (self.info[i].inst_start as usize, self.info[i].inst_len as usize);
            instances::write_fixture(&mut self.inst, start, f, world, MIN_HALF_EXTENT);
            // Plain-RGB indices are appended (the old ones stay unused) unless
            // they fit into the fixture's old slot.
            let (old_direct, old_len) = (self.info[i].direct, self.info[i].direct_len);
            let mut info = fixture_info(f, world, start, len, &mut self.direct);
            if old_direct != u32::MAX && info.direct != u32::MAX && info.direct_len <= old_len {
                let at = info.direct as usize;
                self.direct.copy_within(at.., old_direct as usize);
                self.direct.truncate(at);
                info.direct = old_direct;
            }
            self.info[i] = info;
            grow(&mut self.geom_dirty, start, start + len);
            grow(&mut self.color_dirty, start, start + len);
        }
        if !self.update_layout(&old) {
            self.finish_layout();
        }
        true
    }

    /// Rewrites the instances of fixture `i` in place (same layout), e.g.
    /// after its occlusion flag changed.
    pub fn rewrite(&mut self, i: usize, f: &FixtureCanvasData, world: (f32, f32)) {
        let info = &self.info[i];
        if info.inst_len == 0 { return; }
        let (start, len) = (info.inst_start as usize, info.inst_len as usize);
        let min_half = if info.built_widening > 0.0 { info.built_widening } else { MIN_HALF_EXTENT };
        instances::write_fixture(&mut self.inst, start, f, world, min_half);
        grow(&mut self.geom_dirty, start, start + len);
        grow(&mut self.color_dirty, start, start + len);
    }

    /// Bounds tree, overall bounds and matrix stretch from `info`.
    fn finish_layout(&mut self) {
        let mut nodes = Vec::with_capacity(self.info.len());
        for (i, info) in self.info.iter().enumerate() {
            let b = info.aabb;
            nodes.push(BoundsNode { index: i as u32, env: AABB::from_corners([b[0], b[1]], [b[2], b[3]]) });
        }
        self.tree = RTree::bulk_load(nodes);
        self.bounds = self.union_of_bounds();
        self.max_stretch = self.info.iter().fold(1.0, |m: f32, info| m.max(info.stretch));
        self.layout_finite = self.info.iter().all(|info| finite(&info.aabb));
    }

    /// Union of all draw bounds (None without fixtures).
    fn union_of_bounds(&self) -> Option<[f32; 4]> {
        self.info.iter().fold(None, |acc, info| {
            let b = info.aabb;
            Some(match acc {
                None => b,
                Some(u) => [u[0].min(b[0]), u[1].min(b[1]), u[2].max(b[2]), u[3].max(b[3])],
            })
        })
    }

    /// Incremental `finish_layout` after the fixtures in `old` (index,
    /// previous draw bounds, previous stretch) got new `info`. Gives the
    /// same tree answers, bounds and stretch as a full pass. Only when a
    /// changed fixture defined an edge of the overall bounds (or the
    /// maximum stretch) and no longer does, that value is recomputed over
    /// all fixtures (a plain loop, no tree). False (nothing reliable done)
    /// when a bound is not finite or an old tree entry is missing: the
    /// caller runs `finish_layout`.
    fn update_layout(&mut self, old: &[(usize, [f32; 4], f32)]) -> bool {
        if !self.layout_finite || old.iter().any(|&(i, ..)| !finite(&self.info[i].aabb)) { return false; }
        let Some(bounds) = self.bounds else { return false };
        let env = |b: [f32; 4]| AABB::from_corners([b[0], b[1]], [b[2], b[3]]);
        // Tree: remove all old entries first (an index may repeat), then insert the new ones.
        for &(i, b, _) in old {
            if self.tree.remove(&BoundsNode { index: i as u32, env: env(b) }).is_none() { return false; }
        }
        for &(i, ..) in old {
            self.tree.insert(BoundsNode { index: i as u32, env: env(self.info[i].aabb) });
        }
        // Overall bounds: grow by the new boxes; an edge an old box sat on
        // may move inwards unless a new box still reaches it → recompute.
        let mut grown = bounds;
        for &(i, ..) in old {
            let b = self.info[i].aabb;
            grown = [grown[0].min(b[0]), grown[1].min(b[1]), grown[2].max(b[2]), grown[3].max(b[3])];
        }
        let edge_left = (0..4).any(|k| {
            let on_edge = |v: f32| if k < 2 { v <= bounds[k] } else { v >= bounds[k] };
            old.iter().any(|&(_, b, _)| on_edge(b[k])) && !old.iter().any(|&(i, ..)| on_edge(self.info[i].aabb[k]))
        });
        self.bounds = if edge_left { self.union_of_bounds() } else { Some(grown) };
        // Matrix stretch: same rule (the 1.0 floor never moves).
        let max = self.max_stretch;
        let lost = max > 1.0
            && old.iter().any(|&(_, _, s)| s >= max)
            && !old.iter().any(|&(i, ..)| self.info[i].stretch >= max);
        self.max_stretch = if lost {
            self.info.iter().fold(1.0, |m: f32, info| m.max(info.stretch))
        } else {
            old.iter().fold(max, |m, &(i, ..)| m.max(self.info[i].stretch))
        };
        true
    }

    /// Rewrites the ring colours after a selection / role change.
    pub fn refresh_rings(&mut self, fixtures: &[FixtureCanvasData]) {
        for (f, info) in fixtures.iter().zip(&self.info) {
            if info.inst_len == 0 { continue; }
            let min_half = if info.built_widening > 0.0 { info.built_widening } else { MIN_HALF_EXTENT };
            if let Some((lo, hi)) = instances::write_ring_paint(&mut self.inst, info.inst_start as usize, f, min_half) {
                grow(&mut self.geom_dirty, lo, hi);
                grow(&mut self.color_dirty, lo, hi);
            }
        }
    }

    /// `refresh_rings` for the fixtures at `indices` only (selection by key).
    pub fn refresh_rings_of(&mut self, fixtures: &[FixtureCanvasData], indices: &[usize]) {
        for &i in indices {
            let (Some(f), Some(info)) = (fixtures.get(i), self.info.get(i)) else { continue };
            if info.inst_len == 0 { continue; }
            let min_half = if info.built_widening > 0.0 { info.built_widening } else { MIN_HALF_EXTENT };
            if let Some((lo, hi)) = instances::write_ring_paint(&mut self.inst, info.inst_start as usize, f, min_half) {
                grow(&mut self.geom_dirty, lo, hi);
                grow(&mut self.color_dirty, lo, hi);
            }
        }
    }

    /// Rebuilds the geometry of a collapsed fixture for the current zoom
    /// when its widening changed (no-op for all other fixtures).
    pub fn rewiden(&mut self, i: usize, f: &FixtureCanvasData, world: (f32, f32), scale: f32) {
        let info = &mut self.info[i];
        if !info.t_crit.is_finite() || info.inst_len == 0 { return; }
        let widening = effective_widening(info.t_crit, draw_min_half(scale));
        if widening == info.built_widening { return; }
        info.built_widening = widening;
        let min_half = if widening > 0.0 { widening } else { MIN_HALF_EXTENT };
        let (lo, hi) = (info.inst_start as usize, (info.inst_start + info.inst_len) as usize);
        instances::write_fixture(&mut self.inst, lo, f, world, min_half);
        grow(&mut self.geom_dirty, lo, hi);
        grow(&mut self.color_dirty, lo, hi);
    }
}

/// True when all four coordinates of a box are finite.
fn finite(b: &[f32; 4]) -> bool {
    b.iter().all(|v| v.is_finite())
}

/// Largest stretch of a fixture's matrix (0 for kind fixtures).
fn matrix_stretch(f: &FixtureCanvasData) -> f32 {
    if f.is_kind() { 0.0 } else { affine::max_scale(&f.matrix(MIN_HALF_EXTENT)) }
}

/// Derived data of one fixture whose `len` instances start at `start`.
fn fixture_info(f: &FixtureCanvasData, world: (f32, f32), start: usize, len: usize, direct: &mut Vec<u32>) -> FixtureInfo {
    let (hw, hh) = f.half_size();
    let t_crit = if f.is_kind() { f32::INFINITY } else { affine::collapse_threshold(&f.transform, hw, hh) };
    let body_segs = if f.is_kind() { instances::instanced_body(f).map(|s| s.len()) } else { None };
    FixtureInfo {
        inst_start: start as u32,
        inst_len: len as u32,
        aabb: draw_bounds(f, world, t_crit.is_finite()),
        label_anchor: label_anchor_world(f, world),
        t_crit,
        built_widening: effective_widening(t_crit, MIN_HALF_EXTENT),
        dmx: dmx_span(f),
        body_instanced: body_segs.is_some(),
        body_segs: body_segs.unwrap_or(0) as u32,
        direct: push_direct(direct, f),
        direct_len: 0,
        stretch: matrix_stretch(f),
    }
    .with_direct_len(direct)
}

impl FixtureInfo {
    /// Fills `direct_len` (the indices run to the end of `direct` when just pushed).
    fn with_direct_len(mut self, direct: &[u32]) -> Self {
        self.direct_len = if self.direct == u32::MAX { 0 } else { (direct.len() - self.direct as usize) as u32 };
        self
    }
}

/// DMX indices [r, g, b] of a beam whose colour is exactly its red, green
/// and blue channel (no dimmer, wheel or shutter): its light colour is then
/// (dmx[r], dmx[g], dmx[b]), the same bytes `resolve_rgb` computes.
fn direct_rgb(p: &PhotoRefs) -> Option<[u32; 3]> {
    if !p.color_luts.is_empty() || !p.shutter_channels.is_empty() || !p.dimmer_indices.is_empty()
        || p.legacy_dimmer.is_some() || p.color_channels.len() != 3 {
        return None;
    }
    let mut out = [u32::MAX; 3];
    for ch in p.color_channels {
        let slot = match (ch.r, ch.g, ch.b) {
            (255, 0, 0) => 0,
            (0, 255, 0) => 1,
            (0, 0, 255) => 2,
            _ => return None,
        };
        if out[slot] != u32::MAX { return None; }
        out[slot] = ch.index as u32;
    }
    Some(out)
}

/// Appends the direct RGB indices of all lit beams of a fixture; returns
/// their start, or u32::MAX when any beam needs the general formula.
fn push_direct(direct: &mut Vec<u32>, f: &FixtureCanvasData) -> u32 {
    let refs: Vec<PhotoRefs> = match instances::light_layout(f) {
        LightLayout::Single => vec![f.beams.first().map_or_else(|| PhotoRefs::from_fixture(f), PhotoRefs::from_beam)],
        LightLayout::Multi => f.beams.iter().map(PhotoRefs::from_beam).collect(),
        LightLayout::Kind => f.beams.iter().filter(|b| !b.emitters.is_empty()).map(PhotoRefs::from_beam).collect(),
        LightLayout::None => return u32::MAX,
    };
    let mut idx = Vec::with_capacity(refs.len() * 3);
    for r in &refs {
        match direct_rgb(r) {
            Some(rgb) => idx.extend_from_slice(&rgb),
            None => return u32::MAX,
        }
    }
    let start = direct.len() as u32;
    direct.extend_from_slice(&idx);
    start
}

/// Smallest / largest DMX index of all beams and the fixture-level channels.
fn dmx_span(f: &FixtureCanvasData) -> Option<(u32, u32)> {
    let spans = f.beams.iter().map(|b| PhotoRefs::from_beam(b).dmx_span())
        .chain(std::iter::once(PhotoRefs::from_fixture(f).dmx_span()));
    spans.flatten().fold(None, |acc, (lo, hi)| match acc {
        None => Some((lo as u32, hi as u32)),
        Some((a, b)) => Some((a.min(lo as u32), b.max(hi as u32))),
    })
}

/// World-pixel bounds of everything a fixture draws in world units.
/// `collapsible`: the matrix may get widened at low zoom, so the bounds
/// also cover the unprojected footprint.
fn draw_bounds(f: &FixtureCanvasData, world: (f32, f32), collapsible: bool) -> [f32; 4] {
    let wx = f.world_x * world.0;
    let wy = f.world_y * world.1;
    if f.is_kind() {
        return kind_bounds(f, wx, wy);
    }
    let m = f.matrix(MIN_HALF_EXTENT);
    let (hw, hh) = f.half_size();
    let max_r = (f.width * 16.0).max(f.height * 16.0);
    // Row norms: half extents of a transformed circle of radius 1.
    let (nx, ny) = ((m[0] * m[0] + m[2] * m[2]).sqrt(), (m[1] * m[1] + m[3] * m[3]).sqrt());
    let mut ex = nx * max_r;
    let mut ey = ny * max_r;
    let head_r = if instances::light_layout(f) == LightLayout::Multi { instances::multi_head_radius(f) } else { 0.0 };
    let (rx, ry) = affine::rect_half_extents(&m, hw + head_r, hh + head_r);
    ex = ex.max(rx);
    ey = ey.max(ry);
    if collapsible {
        // Widening never exceeds the unprojected footprint.
        let r = (hw * hw + hh * hh).sqrt().max(max_r) + head_r;
        ex = ex.max(r);
        ey = ey.max(r);
    }
    [wx - ex, wy - ey, wx + ex, wy + ey]
}

/// Bounds of a kind fixture: body, emitters, handles and the AABB outline.
fn kind_bounds(f: &FixtureCanvasData, wx: f32, wy: f32) -> [f32; 4] {
    let (hw, hh) = f.half_size();
    let mut b = [wx - hw, wy - hh, wx + hw, wy + hh];
    let mut add = |x: f32, y: f32, r: f32| {
        b[0] = b[0].min(x - r);
        b[1] = b[1].min(y - r);
        b[2] = b[2].max(x + r);
        b[3] = b[3].max(y + r);
    };
    for p in &f.body {
        match p {
            BodyPrimitive::Polyline { points, width, .. } => {
                for q in points { add(q[0], q[1], width / 2.0); }
            }
            BodyPrimitive::Polygon { points, .. } => {
                for q in points { add(q[0], q[1], 0.0); }
            }
            BodyPrimitive::Circle { center, radius, .. } => add(center[0], center[1], *radius),
            BodyPrimitive::Rect { rect, .. } => {
                add(rect[0], rect[1], 0.0);
                add(rect[0] + rect[2], rect[1] + rect[3], 0.0);
            }
        }
    }
    for beam in &f.beams {
        let r = if beam.emitter_radius > 0.0 { beam.emitter_radius } else { 4.0 };
        for e in &beam.emitters { add(e[0], e[1], r); }
    }
    for h in &f.handles { add(h.x, h.y, 0.0); }
    b
}

/// Returns the label anchor in WORLD pixels: (center x, lower edge y) of the
/// shape actually drawn for the fixture, so the label sits right below it
/// regardless of shape, aspect ratio or rotation.
pub fn label_anchor_world(fixture: &FixtureCanvasData, world: (f32, f32)) -> (f32, f32) {
    let wx = fixture.world_x * world.0;
    let wy = fixture.world_y * world.1;

    if fixture.is_kind() {
        // Kind geometry is already in world pixels → use its bounding box.
        let (mut min_x, mut max_x, mut max_y) = (f32::INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY);
        let mut add = |x: f32, y: f32| {
            min_x = min_x.min(x);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
        };
        for p in &fixture.body {
            match p {
                BodyPrimitive::Polyline { points, width, .. } => {
                    for q in points { add(q[0], q[1] + width / 2.0); }
                }
                BodyPrimitive::Polygon { points, .. } => {
                    for q in points { add(q[0], q[1]); }
                }
                BodyPrimitive::Circle { center, radius, .. } => {
                    add(center[0] - radius, center[1] + radius);
                    add(center[0] + radius, center[1] + radius);
                }
                BodyPrimitive::Rect { rect, .. } => {
                    add(rect[0], rect[1] + rect[3]);
                    add(rect[0] + rect[2], rect[1] + rect[3]);
                }
            }
        }
        for beam in &fixture.beams {
            let r = if beam.emitter_radius > 0.0 { beam.emitter_radius } else { 4.0 };
            for e in &beam.emitters { add(e[0], e[1] + r); }
        }
        if max_y.is_finite() {
            return ((min_x + max_x) / 2.0, max_y);
        }
        // No geometry at all → AABB outline used for the selection ring.
        return (wx, wy + fixture.height * 18.0);
    }

    // Projected matrix (top view without tilt: the plain rotation).
    let m = fixture.matrix(MIN_HALF_EXTENT);
    let half_extent_y = if fixture.svg.is_some() || fixture.beams.len() > 1 {
        // Transformed rectangle (half sizes 18·w / 18·h).
        let (hw, hh) = fixture.half_size();
        affine::rect_half_extents(&m, hw, hh).1
    } else {
        // Transformed ellipse (radii 16·w / 16·h).
        affine::ellipse_half_extent_y(&m, 16.0 * fixture.width, 16.0 * fixture.height)
    };
    (wx, wy + half_extent_y)
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// Kind fixture at x with RGB beams (base address `ch`), each with `per` emitters.
    fn kind(id: &str, x: f32, ch: u32, beams: usize, per: usize) -> FixtureCanvasData {
        let beams: Vec<String> = (0..beams).map(|b| {
            let c = ch + b as u32 * 3;
            let em: Vec<String> = (0..per).map(|e| format!("[{},{}]", x + (b * per + e) as f32 * 4.0, 100.0)).collect();
            format!(r#"{{"id":"{b}","localX":0,"localY":0,"emitters":[{}],"emitterRadius":1,
                "colorChannels":[{{"index":{c},"r":255,"g":0,"b":0}},{{"index":{},"r":0,"g":255,"b":0}},{{"index":{},"r":0,"g":0,"b":255}}]}}"#,
                em.join(","), c + 1, c + 2)
        }).collect();
        serde_json::from_str(&format!(r#"{{"id":"{id}","name":"","worldX":{},"worldY":0.1,"width":1,"height":1,"svg":null,"channelStart":0,"beams":[{}]}}"#,
            x / 1000.0, beams.join(","))).unwrap()
    }

    /// Direct indices of fixture `i`.
    fn direct_of(s: &Scene, i: usize) -> Vec<u32> {
        let info = &s.info[i];
        s.direct[info.direct as usize..(info.direct + info.direct_len) as usize].to_vec()
    }

    #[test]
    fn in_place_update_never_overwrites_other_fixtures_direct_indices() {
        // a: 1 beam × 4 emitters; b follows. Then a regroups into 4 beams × 1 emitter
        // (same instance count, longer index list).
        let mut fixtures = vec![kind("a", 100.0, 0, 1, 4), kind("b", 400.0, 100, 2, 1)];
        let mut scene = Scene::build(&fixtures, (1000.0, 1000.0));
        assert_eq!(direct_of(&scene, 1), vec![100, 101, 102, 103, 104, 105]);
        fixtures[0] = kind("a", 100.0, 0, 4, 1);
        assert!(scene.update(&fixtures, &[0], (1000.0, 1000.0)));
        assert_eq!(direct_of(&scene, 0), (0..12).collect::<Vec<u32>>());
        assert_eq!(direct_of(&scene, 1), vec![100, 101, 102, 103, 104, 105]);
        // Shrinking again reuses a's slot.
        fixtures[0] = kind("a", 100.0, 50, 1, 4);
        assert!(scene.update(&fixtures, &[0], (1000.0, 1000.0)));
        assert_eq!(direct_of(&scene, 0), vec![50, 51, 52]);
        assert_eq!(direct_of(&scene, 1), vec![100, 101, 102, 103, 104, 105]);
    }
}
