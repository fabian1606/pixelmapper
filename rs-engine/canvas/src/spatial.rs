use rstar::{Envelope, RTree, AABB, RTreeObject};
use crate::affine::{self, Mat2, MIN_HALF_EXTENT};
use crate::types::FixtureCanvasData;

/// Depth difference (normalized world units) below which two fixtures count
/// as equally near (ties fall back to draw order).
pub const DEPTH_EPS: f32 = 1e-4;

/// R-tree entry of one fixture (ids are looked up in the fixture list by
/// `index`, so building the tree clones no strings).
#[derive(Debug, Clone, PartialEq)]
pub struct FixtureNode {
    /// Index into the (depth-sorted) fixture list = draw order.
    pub index: usize,
    pub center_x: f32, // world pixels
    pub center_y: f32, // world pixels
    pub half_width: f32,  // local pixels
    pub half_height: f32, // local pixels
    /// Projected fixture matrix (widened when degenerate, see `affine.rs`).
    pub matrix: Mat2,
    /// Depth along the view direction (smaller = closer to the camera).
    pub depth: f32,
}

impl FixtureNode {
    /// Node of fixture `index` (draw order) in a world of `world_w × world_h` px.
    pub fn of(index: usize, f: &FixtureCanvasData, world_w: f32, world_h: f32) -> Self {
        let (half_width, half_height) = f.half_size();
        FixtureNode {
            index,
            center_x: f.world_x * world_w,
            center_y: f.world_y * world_h,
            half_width,
            half_height,
            matrix: f.matrix(MIN_HALF_EXTENT),
            depth: f.depth,
        }
    }

    /// Half extents of the axis-aligned box enclosing the transformed body.
    pub fn transformed_half_extents(&self) -> (f32, f32) {
        affine::rect_half_extents(&self.matrix, self.half_width, self.half_height)
    }

    /// Precise test against the transformed body rectangle (world pixels).
    pub fn contains(&self, wx: f32, wy: f32) -> bool {
        let dx = wx - self.center_x;
        let dy = wy - self.center_y;
        // Transform the point into the fixture's local (unprojected) frame.
        match affine::inverse_apply(&self.matrix, dx, dy) {
            Some((lx, ly)) => lx.abs() <= self.half_width && ly.abs() <= self.half_height,
            // Singular even after widening (zero-size fixture): use the AABB.
            None => {
                let (hx, hy) = self.transformed_half_extents();
                dx.abs() <= hx && dy.abs() <= hy
            }
        }
    }

    /// True when `self` is in front of `other` (smaller depth, ties: drawn later).
    pub fn nearer_than(&self, other: &FixtureNode) -> bool {
        if (self.depth - other.depth).abs() > DEPTH_EPS {
            self.depth < other.depth
        } else {
            self.index > other.index
        }
    }
}

impl rstar::RTreeObject for FixtureNode {
    type Envelope = AABB<[f32; 2]>;

    fn envelope(&self) -> Self::Envelope {
        // Enclose the transformed body so rotated / projected fixtures stay
        // grabbable along their whole length (precise filtering happens in
        // hits_at).
        let (hw, hh) = self.transformed_half_extents();
        AABB::from_corners(
            [self.center_x - hw, self.center_y - hh],
            [self.center_x + hw, self.center_y + hh],
        )
    }
}

impl rstar::PointDistance for FixtureNode {
    fn distance_2(&self, point: &[f32; 2]) -> f32 {
        rstar::Envelope::distance_2(&self.envelope(), point)
    }
}

pub struct SpatialIndex {
    pub tree: RTree<FixtureNode>,
}

impl SpatialIndex {
    pub fn new() -> Self {
        Self { tree: RTree::new() }
    }

    /// Rebuilds the tree. `fixtures` must be in draw order (depth sorted):
    /// node indices refer to it.
    pub fn rebuild(&mut self, fixtures: &[FixtureCanvasData], world_w: f32, world_h: f32) {
        let nodes: Vec<FixtureNode> = fixtures.iter().enumerate()
            .map(|(index, f)| FixtureNode::of(index, f, world_w, world_h))
            .collect();
        self.tree = RTree::bulk_load(nodes);
    }

    /// Incremental update after fixtures were replaced in place (same draw
    /// indices): removes the node of each `(index, previous fixture)` and
    /// inserts the node of `fixtures[index]`. Returns the old and new
    /// envelopes of the replaced nodes, or None when an old node was not in
    /// the tree or a new one is not finite (NaN coordinates): the tree is
    /// then inconsistent and the caller must `rebuild` it.
    pub fn replace(
        &mut self,
        previous: &[FixtureNode],
        fixtures: &[FixtureCanvasData],
        world_w: f32,
        world_h: f32,
    ) -> Option<Vec<AABB<[f32; 2]>>> {
        let mut envelopes = Vec::with_capacity(previous.len() * 2);
        for node in previous {
            envelopes.push(node.envelope());
            self.tree.remove(node)?;
        }
        for old in previous {
            let index = old.index;
            let node = FixtureNode::of(index, &fixtures[index], world_w, world_h);
            let env = node.envelope();
            // A non-finite envelope would poison the inner envelopes of its
            // insertion path differently than a bulk load does: rebuild instead.
            let (lo, hi) = (env.lower(), env.upper());
            if !(lo[0].is_finite() && lo[1].is_finite() && hi[0].is_finite() && hi[1].is_finite()) { return None; }
            envelopes.push(env);
            self.tree.insert(node);
        }
        Some(envelopes)
    }

    /// Draw indices of all fixtures whose center lies inside `env` (the
    /// same point-in-envelope test the tree applies in `hits_at`). A node's
    /// center lies inside its own envelope, so every such node intersects `env`.
    pub fn centers_in<'a>(&'a self, env: &'a AABB<[f32; 2]>) -> impl Iterator<Item = usize> + 'a {
        self.tree.locate_in_envelope_intersecting(env)
            .filter(move |n| env.contains_point(&[n.center_x, n.center_y]))
            .map(|n| n.index)
    }

    /// Nodes whose transformed body contains the world point, sorted near →
    /// far (smallest depth first; equal depths: the one drawn on top first).
    pub fn hits_at(&self, wx: f32, wy: f32) -> Vec<&FixtureNode> {
        let mut hits: Vec<&FixtureNode> = self.tree.locate_all_at_point(&[wx, wy])
            .filter(|n| n.contains(wx, wy))
            .collect();
        // `nearer_than` is not transitive across chains of near-equal depths
        // (each pair within DEPTH_EPS), so the stable sort below could depend
        // on the tree's iteration order. Starting from draw order makes the
        // result a function of the hit set alone (incremental tree updates
        // and bulk loads then answer identically).
        hits.sort_unstable_by_key(|n| n.index);
        hits.sort_by(|a, b| {
            if a.nearer_than(b) { std::cmp::Ordering::Less }
            else if b.nearer_than(a) { std::cmp::Ordering::Greater }
            else { std::cmp::Ordering::Equal }
        });
        hits
    }

    /// `hits_at` with deferred updates: nodes of `skip` indices in the tree
    /// are stale and ignored, `extra` holds their current nodes. Same order
    /// as `hits_at` over a tree holding the current nodes (the order is a
    /// function of the hit set).
    pub fn hits_at_with(&self, wx: f32, wy: f32, skip: &std::collections::HashSet<usize>, extra: &[FixtureNode]) -> Vec<FixtureNode> {
        let mut hits: Vec<FixtureNode> = self.tree.locate_all_at_point(&[wx, wy])
            .filter(|n| !skip.contains(&n.index) && n.contains(wx, wy))
            .cloned()
            .collect();
        hits.extend(extra.iter().filter(|n| n.envelope().contains_point(&[wx, wy]) && n.contains(wx, wy)).cloned());
        hits.sort_unstable_by_key(|n| n.index);
        hits.sort_by(|a, b| {
            if a.nearer_than(b) { std::cmp::Ordering::Less }
            else if b.nearer_than(a) { std::cmp::Ordering::Greater }
            else { std::cmp::Ordering::Equal }
        });
        hits
    }

    /// `marquee_select` with deferred updates (see `hits_at_with`).
    pub fn marquee_select_with(&self, start_x: f32, start_y: f32, end_x: f32, end_y: f32,
        skip: &std::collections::HashSet<usize>, extra: &[FixtureNode]) -> Vec<usize> {
        let env = AABB::from_corners([start_x.min(end_x), start_y.min(end_y)], [start_x.max(end_x), start_y.max(end_y)]);
        let mut out: Vec<usize> = self.tree.locate_in_envelope_intersecting(&env)
            .filter(|n| !skip.contains(&n.index))
            .map(|node| node.index)
            .collect();
        out.extend(extra.iter().filter(|n| n.envelope().intersects(&env)).map(|n| n.index));
        out.sort_unstable();
        out
    }

    /// Draw index of the nearest fixture at a world point.
    pub fn hit_test(&self, wx: f32, wy: f32) -> Option<usize> {
        self.hits_at(wx, wy).first().map(|n| n.index)
    }

    /// Draw indices of every fixture whose transformed body contains the point, near → far.
    pub fn hit_test_all(&self, wx: f32, wy: f32) -> Vec<usize> {
        self.hits_at(wx, wy).into_iter().map(|n| n.index).collect()
    }

    /// Draw indices of all fixtures whose transformed bounds intersect the
    /// rectangle, ascending (independent of the tree's layout).
    pub fn marquee_select(&self, start_x: f32, start_y: f32, end_x: f32, end_y: f32) -> Vec<usize> {
        let min_x = start_x.min(end_x);
        let max_x = start_x.max(end_x);
        let min_y = start_y.min(end_y);
        let max_y = start_y.max(end_y);
        let env = AABB::from_corners([min_x, min_y], [max_x, max_y]);
        let mut out: Vec<usize> = self.tree.locate_in_envelope_intersecting(&env)
            .map(|node| node.index)
            .collect();
        out.sort_unstable();
        out
    }
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// Minimal classic fixture at world px (x, y) with a matrix and depth.
    fn fixture(id: &str, x: f32, y: f32, w: f32, h: f32, transform: [f32; 4], depth: f32) -> FixtureCanvasData {
        let json = format!(
            r#"{{"id":"{id}","name":"","worldX":{},"worldY":{},"width":{w},"height":{h},"transform":[{},{},{},{}],"depth":{depth},"svg":null,"channelStart":0}}"#,
            x / 1000.0, y / 1000.0, transform[0], transform[1], transform[2], transform[3],
        );
        serde_json::from_str(&json).unwrap()
    }

    #[test]
    fn rotated_bounds_cover_the_whole_bar() {
        // Bar 4 × 0.5 (half 72 × 9 px) rotated 90°: extends along y.
        let mut idx = SpatialIndex::new();
        idx.rebuild(&[fixture("a", 500.0, 500.0, 4.0, 0.5, [0.0, 1.0, -1.0, 0.0], 0.0)], 1000.0, 1000.0);
        assert_eq!(idx.hit_test(500.0, 560.0), Some(0));
        assert_eq!(idx.hit_test(560.0, 500.0), None);
    }

    #[test]
    fn collapsed_bar_stays_hittable() {
        // Local x axis points at the camera: the bar collapses to its height.
        let mut idx = SpatialIndex::new();
        idx.rebuild(&[fixture("a", 500.0, 500.0, 4.0, 0.5, [0.0, 0.0, 0.0, 1.0], 0.0)], 1000.0, 1000.0);
        assert_eq!(idx.hit_test(501.0, 505.0), Some(0));
        assert_eq!(idx.hit_test(520.0, 500.0), None);
    }

    #[test]
    fn hit_stack_is_sorted_near_to_far() {
        let id = [1.0, 0.0, 0.0, 1.0];
        // Draw order = depth sorted far → near (as sync_fixtures does).
        let fixtures = [
            fixture("far", 500.0, 500.0, 1.0, 1.0, id, 0.5),
            fixture("mid", 505.0, 500.0, 1.0, 1.0, id, 0.2),
            fixture("near", 495.0, 500.0, 1.0, 1.0, id, -0.3),
        ];
        let mut idx = SpatialIndex::new();
        idx.rebuild(&fixtures, 1000.0, 1000.0);
        // Indices: far 0, mid 1, near 2.
        assert_eq!(idx.hit_test_all(500.0, 500.0), vec![2, 1, 0]);
        assert_eq!(idx.hit_test(500.0, 500.0), Some(2));
    }

    #[test]
    fn equal_depth_prefers_the_fixture_drawn_on_top() {
        let id = [1.0, 0.0, 0.0, 1.0];
        let fixtures = [fixture("a", 500.0, 500.0, 1.0, 1.0, id, 0.0), fixture("b", 500.0, 500.0, 1.0, 1.0, id, 0.0)];
        let mut idx = SpatialIndex::new();
        idx.rebuild(&fixtures, 1000.0, 1000.0);
        // b (index 1) is drawn on top.
        assert_eq!(idx.hit_test_all(500.0, 500.0), vec![1, 0]);
    }
}
