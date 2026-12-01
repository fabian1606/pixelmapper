//! Per-frame plan: which fixtures are visible and in which passes their
//! parts are drawn.
//!
//! Lights and rings are drawn by the instanced pass (few GL draw calls for
//! any number of heads); everything else (kind bodies and handles, SVG
//! fixtures, pick marks) by femtovg. Fixtures are painted far → near, so
//! when a femtovg part and an instanced part overlap, their order must be
//! kept. Parts are assigned to alternating *slots* (even = femtovg, odd =
//! instanced); a part goes into the first slot of its type that comes after
//! every overlapping part drawn before it. Without overlaps everything lands
//! in slots 0–2, i.e. one instanced draw and at most two femtovg flushes.

use rstar::{AABB, RTree};
use crate::instances::LightLayout;
use crate::render::RenderState;
use crate::scene::{BoundsNode, FixtureInfo, Scene};
use crate::style::SCREEN_MARGIN_PX;
use crate::types::{EffectRole, FixtureCanvasData, PickMark};

/// A part of a fixture drawn by femtovg.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FemtoPart {
    /// Kind body primitives (below the emitters).
    KindBody,
    /// Kind selection outline + handles (above the emitters).
    KindOverlay,
    /// Custom SVG fixture incl. its selection ring and pick mark.
    Svg,
    /// Pick mark of a classic fixture (above its ring).
    PickMark,
}

/// One pass of the frame.
#[derive(Debug, Clone, PartialEq)]
pub enum Pass {
    /// femtovg parts in draw order (fixture index, part).
    Femto(Vec<(u32, FemtoPart)>),
    /// Instance ranges [start, end) of the instanced pass.
    Inst(Vec<(u32, u32)>),
}

/// Result of planning a frame.
#[derive(Debug, Default)]
pub struct FramePlan {
    /// Visible fixture indices, ascending (= draw order).
    pub visible: Vec<u32>,
    pub passes: Vec<Pass>,
}

/// The ordered parts of a fixture: femtovg before / instanced / femtovg after.
#[derive(Debug, Clone, Copy)]
struct Parts {
    before: Option<FemtoPart>,
    inst: bool,
    after: Option<FemtoPart>,
}

/// Parts a fixture draws this frame (depends on selection, marks, handles).
fn parts_of(f: &FixtureCanvasData, info: &FixtureInfo) -> Parts {
    let inst_len = info.inst_len;
    if f.is_kind() {
        // An instanced body brings its outline along (alpha 0 when off).
        let outline = !info.body_instanced
            && (f.selected || f.remote_selection_color.is_some() || f.effect_role != EffectRole::None);
        let handles = f.handles.iter().any(|h| h.active(f.selected, f.edit_mode));
        Parts {
            before: (!f.body.is_empty() && !info.body_instanced).then_some(FemtoPart::KindBody),
            inst: inst_len > 0,
            after: (outline || handles).then_some(FemtoPart::KindOverlay),
        }
    } else if crate::instances::light_layout(f) == LightLayout::None {
        Parts { before: Some(FemtoPart::Svg), inst: false, after: None }
    } else {
        Parts { before: None, inst: inst_len > 0, after: (f.mark != PickMark::None).then_some(FemtoPart::PickMark) }
    }
}

/// Reusable per-frame scratch state.
#[derive(Default)]
pub struct Planner {
    /// Frame stamp per fixture (slot of this frame valid when equal).
    stamp: Vec<u32>,
    /// Last slot of each fixture's parts this frame.
    last_slot: Vec<u32>,
    frame: u32,
    /// Visibility bitset (one bit per fixture).
    bits: Vec<u64>,
}

/// Smallest slot ≥ `from` of the wanted parity (femtovg even, instanced odd).
fn next_slot(from: i64, instanced: bool) -> i64 {
    let want = if instanced { 1 } else { 0 };
    let s = from.max(0);
    if s % 2 == want { s } else { s + 1 }
}

/// Viewport in world px, grown by `margin` world px.
pub fn viewport_world(state: &RenderState, margin: f32) -> [f32; 4] {
    let s = state.scale;
    [
        -state.cam_x / s - margin,
        -state.cam_y / s - margin,
        (state.viewport_w - state.cam_x) / s + margin,
        (state.viewport_h - state.cam_y) / s + margin,
    ]
}

/// Envelope of a world box grown by `m`.
fn env(b: [f32; 4], m: f32) -> AABB<[f32; 2]> {
    AABB::from_corners([b[0] - m, b[1] - m], [b[2] + m, b[3] + m])
}

impl Planner {
    /// Visible fixtures (draw bounds + screen margin intersect the viewport), ascending.
    pub fn visible(&mut self, scene: &Scene, margin: f32, view: [f32; 4]) -> Vec<u32> {
        let n = scene.info.len();
        let Some(b) = scene.bounds else { return Vec::new() };
        // Everything on screen: no index query needed.
        if b[0] - margin >= view[0] && b[1] - margin >= view[1] && b[2] + margin <= view[2] && b[3] + margin <= view[3] {
            return (0..n as u32).collect();
        }
        self.bits.clear();
        self.bits.resize(n.div_ceil(64), 0);
        let query = AABB::from_corners([view[0] - margin, view[1] - margin], [view[2] + margin, view[3] + margin]);
        for node in scene.tree.locate_in_envelope_intersecting(&query) {
            self.bits[node.index as usize / 64] |= 1 << (node.index % 64);
        }
        let mut out = Vec::new();
        for (w, &word) in self.bits.iter().enumerate() {
            let mut bits = word;
            while bits != 0 {
                let t = bits.trailing_zeros();
                out.push(w as u32 * 64 + t);
                bits &= bits - 1;
            }
        }
        out
    }

    /// Plans the frame: visible fixtures and their passes.
    pub fn plan(&mut self, scene: &Scene, fixtures: &[FixtureCanvasData], state: &RenderState) -> FramePlan {
        let n = fixtures.len();
        if self.stamp.len() != n {
            self.stamp = vec![0; n];
            self.last_slot = vec![0; n];
        }
        self.frame = self.frame.wrapping_add(1).max(1);
        let frame = self.frame;
        // Screen-px extras grow with the fixture frame's stretch.
        let margin = SCREEN_MARGIN_PX * scene.max_stretch.max(1.0) / state.scale;
        let visible = self.visible(scene, margin, viewport_world(state, 0.0));

        let mut femto: Vec<Vec<(u32, FemtoPart)>> = Vec::new();
        let mut inst: Vec<Vec<(u32, u32)>> = Vec::new();
        // Slot of the last appended instance range (merging consecutive ranges).
        let mut last_inst_slot = -1i64;
        // Fixtures whose parts end above slot 1: later fixtures overlapping them must follow.
        let mut elevated: RTree<BoundsNode> = RTree::new();

        for &i in &visible {
            let iu = i as usize;
            let f = &fixtures[iu];
            let info = &scene.info[iu];
            let parts = parts_of(f, info);
            if parts.before.is_none() && !parts.inst && parts.after.is_none() { continue; }

            // Lowest slot allowed by overlapping fixtures drawn earlier.
            let mut base = -1i64;
            let grown = env(info.aabb, 2.0 * margin);
            if parts.before.is_some() {
                // A femtovg part first: it must come after any overlapping earlier part.
                for node in scene.tree.locate_in_envelope_intersecting(&grown) {
                    let j = node.index as usize;
                    if j < iu && self.stamp[j] == frame { base = base.max(self.last_slot[j] as i64); }
                }
            } else if elevated.size() > 0 {
                // Instanced first: same-slot order is draw order, only elevated ones matter.
                for node in elevated.locate_in_envelope_intersecting(&grown) {
                    base = base.max(self.last_slot[node.index as usize] as i64);
                }
            }

            let mut cur = base;
            if let Some(part) = parts.before {
                cur = next_slot(cur, false);
                push_slot(&mut femto, cur as usize / 2, (i, part));
            }
            if parts.inst {
                cur = next_slot(cur, true);
                let k = cur as usize / 2;
                let range = (info.inst_start, info.inst_start + info.inst_len);
                if inst.len() <= k { inst.resize_with(k + 1, Vec::new); }
                match inst[k].last_mut() {
                    // Consecutive in this slot: extend over the hidden instances in between.
                    Some(last) if last_inst_slot == cur => last.1 = range.1,
                    _ => inst[k].push(range),
                }
                last_inst_slot = cur;
            }
            if let Some(part) = parts.after {
                cur = next_slot(cur, false);
                push_slot(&mut femto, cur as usize / 2, (i, part));
            }
            self.stamp[iu] = frame;
            self.last_slot[iu] = cur as u32;
            if cur > 1 {
                elevated.insert(BoundsNode { index: i, env: env(info.aabb, 0.0) });
            }
        }

        // Slots in order: femtovg 0, instanced 1, femtovg 2, …
        let mut passes = Vec::new();
        for k in 0..femto.len().max(inst.len()) {
            if let Some(parts) = femto.get_mut(k).filter(|p| !p.is_empty()) {
                passes.push(Pass::Femto(std::mem::take(parts)));
            }
            if let Some(ranges) = inst.get_mut(k).filter(|r| !r.is_empty()) {
                passes.push(Pass::Inst(std::mem::take(ranges)));
            }
        }
        FramePlan { visible, passes }
    }
}

/// Appends a femtovg part to slot pair `k`.
fn push_slot(femto: &mut Vec<Vec<(u32, FemtoPart)>>, k: usize, item: (u32, FemtoPart)) {
    if femto.len() <= k { femto.resize_with(k + 1, Vec::new); }
    femto[k].push(item);
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// Classic single-head fixture at world px (x, y) (world 1000²).
    fn classic(id: &str, x: f32, y: f32) -> String {
        format!(r#"{{"id":"{id}","name":"","worldX":{},"worldY":{},"width":1,"height":1,"svg":null,"channelStart":0,"beams":[{{"id":"0","localX":0,"localY":0}}]}}"#, x / 1000.0, y / 1000.0)
    }

    /// Kind strip from (x, y) to (x + 100, y) with two emitters; `rect`:
    /// a rect body (femtovg) instead of a polyline (instanced).
    fn strip(id: &str, x: f32, y: f32, selected: bool, rect: bool) -> String {
        let body = if rect {
            format!(r#"{{"type":"rect","rect":[{x},{},100,6],"style":{{"fill":[40,40,40,220]}}}}"#, y - 3.0)
        } else {
            format!(r#"{{"type":"polyline","points":[[{x},{y}],[{},{y}]],"width":5}}"#, x + 100.0)
        };
        format!(r#"{{"id":"{id}","name":"","worldX":{},"worldY":{},"width":4,"height":1,"svg":null,"channelStart":0,"selected":{selected},
            "body":[{body}],
            "beams":[{{"id":"0","localX":0,"localY":0,"emitters":[[{},{y}],[{},{y}]],"emitterRadius":3}}]}}"#,
            (x + 50.0) / 1000.0, y / 1000.0, x + 25.0, x + 75.0)
    }

    fn plan(json: &[String], scale: f32) -> FramePlan {
        let fixtures: Vec<FixtureCanvasData> = serde_json::from_str(&format!("[{}]", json.join(","))).unwrap();
        let scene = Scene::build(&fixtures, (1000.0, 1000.0));
        let state = RenderState { scale, viewport_w: 1000.0 * scale, viewport_h: 1000.0 * scale, ..Default::default() };
        Planner::default().plan(&scene, &fixtures, &state)
    }

    #[test]
    fn classic_only_is_one_instanced_draw() {
        let p = plan(&[classic("a", 100.0, 100.0), classic("b", 500.0, 500.0), classic("c", 900.0, 100.0)], 1.0);
        assert_eq!(p.visible, vec![0, 1, 2]);
        assert_eq!(p.passes, vec![Pass::Inst(vec![(0, 6)])]);
    }

    #[test]
    fn polyline_strips_are_fully_instanced() {
        // Body segment + 2 emitters + outline segment per strip.
        let p = plan(&[strip("a", 100.0, 100.0, true, false), classic("x", 500.0, 500.0), strip("b", 100.0, 100.0, false, false)], 1.0);
        assert_eq!(p.passes, vec![Pass::Inst(vec![(0, 10)])]);
    }

    #[test]
    fn separate_kind_strips_share_three_slots() {
        let p = plan(&[strip("a", 100.0, 100.0, true, true), classic("x", 500.0, 500.0), strip("b", 100.0, 800.0, true, true)], 1.0);
        assert_eq!(p.passes, vec![
            Pass::Femto(vec![(0, FemtoPart::KindBody), (2, FemtoPart::KindBody)]),
            Pass::Inst(vec![(0, 6)]),
            Pass::Femto(vec![(0, FemtoPart::KindOverlay), (2, FemtoPart::KindOverlay)]),
        ]);
    }

    #[test]
    fn overlapping_parts_keep_their_order() {
        // Strip b crosses classic x, which is drawn after selected strip a's overlay.
        let p = plan(&[strip("a", 100.0, 100.0, true, true), classic("x", 150.0, 100.0), strip("b", 100.0, 100.0, false, true)], 1.0);
        assert_eq!(p.passes, vec![
            Pass::Femto(vec![(0, FemtoPart::KindBody)]),
            Pass::Inst(vec![(0, 2)]),
            Pass::Femto(vec![(0, FemtoPart::KindOverlay)]),
            Pass::Inst(vec![(2, 4)]),
            Pass::Femto(vec![(2, FemtoPart::KindBody)]),
            Pass::Inst(vec![(4, 6)]),
        ]);
    }

    #[test]
    fn culls_by_the_viewport() {
        let fixtures: Vec<FixtureCanvasData> = serde_json::from_str(&format!("[{},{}]", classic("a", 100.0, 100.0), classic("b", 900.0, 900.0))).unwrap();
        let scene = Scene::build(&fixtures, (1000.0, 1000.0));
        // Zoomed onto a (viewport 400 px at scale 2 shows world 0..200).
        let state = RenderState { scale: 2.0, viewport_w: 400.0, viewport_h: 400.0, ..Default::default() };
        let p = Planner::default().plan(&scene, &fixtures, &state);
        assert_eq!(p.visible, vec![0]);
        assert_eq!(p.passes, vec![Pass::Inst(vec![(0, 2)])]);
    }
}
