// ── View faces ───────────────────────────────────
//
// View faces plan, Phase 5: every effect and modifier instance computes in
// 2D on the projection of the heads onto its face (one face of a cube
// around the stage). Mirror of `app/utils/views/view-faces.ts`; ids and the
// table must match (shared vectors in `view_vectors.json`).
//
// World: x right, y toward the front of the stage (down on the top view),
// z = height, all normalized. A face maps a point to canvas (u, v):
//
//   face    u       v
//   top     x       y        (identity: the classic 2D top view)
//   bottom  x       1 − y
//   front   x       −z
//   back    1 − x   −z
//   right   1 − y   −z
//   left    y       −z
//
// Depth is ignored (plugins and effects stay 2D). `Sample.z` keeps the
// true height in every face.
//
// `ViewCache` keeps the projected (u, v) of every target and head plus a
// `Room` per face that an effect or instance uses; it is rebuilt lazily
// after a layout change, so a frame does no projection allocations. `top`
// is never cached: it reads the world coordinates and the layout's room
// directly, which keeps it bit-identical to the engine before view faces.

use crate::room::Room;

// ── Faces ────────────────────────────────────────

/// One face of the view cube (wire ids 0–5, see `from_id`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ViewFace {
    #[default]
    Top,
    Bottom,
    Front,
    Back,
    Left,
    Right,
}

/// Number of faces (cache slots).
pub const VIEW_FACE_COUNT: usize = 6;

impl ViewFace {
    /// Face of a wire id; unknown ids fall back to `Top`.
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => Self::Bottom,
            2 => Self::Front,
            3 => Self::Back,
            4 => Self::Left,
            5 => Self::Right,
            _ => Self::Top,
        }
    }

    /// Wire id (index of the cache slot).
    pub fn id(self) -> u8 {
        match self {
            Self::Top => 0,
            Self::Bottom => 1,
            Self::Front => 2,
            Self::Back => 3,
            Self::Left => 4,
            Self::Right => 5,
        }
    }

    /// Canvas position (u, v) of the normalized world point (x, y, z).
    pub fn project(self, x: f32, y: f32, z: f32) -> (f32, f32) {
        match self {
            Self::Top => (x, y),
            Self::Bottom => (x, 1.0 - y),
            Self::Front => (x, -z),
            Self::Back => (1.0 - x, -z),
            Self::Right => (1.0 - y, -z),
            Self::Left => (y, -z),
        }
    }
}

// ── Face sets and per-sample points ──────────

/// Bit of `face` in a face set (`u8`, one bit per wire id).
pub fn face_bit(face: ViewFace) -> u8 {
    1 << face.id()
}

/// Position (u, v) of one sample in every face of a face set (per-element
/// view faces: each motion segment and texture reads its own face). Lives
/// on the stack, so filling it per sample does not allocate.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct FacePoints {
    points: [(f32, f32); VIEW_FACE_COUNT],
}

impl FacePoints {
    /// The same point in every face (tests and single-face callers).
    pub fn uniform(x: f32, y: f32) -> Self {
        Self { points: [(x, y); VIEW_FACE_COUNT] }
    }

    /// Point of the sample in `face` (only meaningful for filled faces).
    pub fn get(&self, face: ViewFace) -> (f32, f32) {
        self.points[face.id() as usize]
    }

    /// Sets the point of the sample in `face`.
    pub fn set(&mut self, face: ViewFace, p: (f32, f32)) {
        self.points[face.id() as usize] = p;
    }
}

// ── Cache ────────────────────────────────────────

/// Projected positions and room of one face.
#[derive(Debug, Clone)]
pub struct FaceCache {
    /// (u, v) per render target (same order as `EffectEngine::targets`).
    pub targets: Vec<(f32, f32)>,
    /// (u, v) per head (same order as `EffectEngine::heads`).
    pub heads: Vec<(f32, f32)>,
    /// Bounding box of the projected targets (`Sample.u/v`, frame aspect).
    pub room: Room,
}

/// Per-face projections, built on demand and dropped on layout changes.
#[derive(Debug, Clone, Default)]
pub struct ViewCache {
    faces: [Option<FaceCache>; VIEW_FACE_COUNT],
}

impl ViewCache {
    /// Drops every face (call after the layout changed).
    pub fn clear(&mut self) {
        self.faces = Default::default();
    }

    /// Builds `face` from the target and head positions (x, y, z) unless it
    /// is cached already. `top` needs no cache and is skipped.
    pub fn ensure(
        &mut self,
        face: ViewFace,
        targets: impl Iterator<Item = (f32, f32, f32)>,
        heads: impl Iterator<Item = (f32, f32, f32)>,
        meters_per_unit: f32,
    ) {
        let slot = &mut self.faces[face.id() as usize];
        if face == ViewFace::Top || slot.is_some() {
            return;
        }
        let targets: Vec<(f32, f32)> = targets.map(|(x, y, z)| face.project(x, y, z)).collect();
        let heads: Vec<(f32, f32)> = heads.map(|(x, y, z)| face.project(x, y, z)).collect();
        let room = Room::from_points(targets.iter().copied(), meters_per_unit);
        *slot = Some(FaceCache { targets, heads, room });
    }

    /// Re-projects the moved targets / heads (index ranges, positions from
    /// `target_at` / `head_at`) of every cached face and recomputes each
    /// face's room: the same values `ensure` builds from the new positions.
    pub fn update_moved(
        &mut self,
        targets: &[std::ops::Range<usize>],
        target_at: impl Fn(usize) -> (f32, f32, f32),
        heads: &[std::ops::Range<usize>],
        head_at: impl Fn(usize) -> (f32, f32, f32),
        meters_per_unit: f32,
    ) {
        for (id, slot) in self.faces.iter_mut().enumerate() {
            let Some(cache) = slot.as_mut() else { continue };
            let face = ViewFace::from_id(id as u8);
            for i in targets.iter().flat_map(|r| r.clone()) {
                let (x, y, z) = target_at(i);
                cache.targets[i] = face.project(x, y, z);
            }
            for h in heads.iter().flat_map(|r| r.clone()) {
                let (x, y, z) = head_at(h);
                cache.heads[h] = face.project(x, y, z);
            }
            cache.room = Room::from_points(cache.targets.iter().copied(), meters_per_unit);
        }
    }

    /// Cached projection of `face` (`None` for `top` or before `ensure`).
    pub fn face(&self, face: ViewFace) -> Option<&FaceCache> {
        if face == ViewFace::Top { None } else { self.faces[face.id() as usize].as_ref() }
    }

    /// True when `face` is cached (tests).
    pub fn is_cached(&self, face: ViewFace) -> bool {
        self.faces[face.id() as usize].is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const VECTORS: &str = include_str!("view_vectors.json");

    // ── Shared vectors ───────────────────────────

    #[test]
    fn projection_vectors() {
        let table: Value = serde_json::from_str(VECTORS).unwrap();
        let f = |v: &Value| v.as_f64().unwrap() as f32;
        for c in table["project"].as_array().unwrap() {
            let face = ViewFace::from_id(c["id"].as_u64().unwrap() as u8);
            let p = &c["point"];
            let (u, v) = face.project(f(&p["x"]), f(&p["y"]), f(&p["z"]));
            assert!((u - f(&c["u"])).abs() < 1e-6 && (v - f(&c["v"])).abs() < 1e-6, "{}: got ({u}, {v})", c["face"]);
        }
    }

    #[test]
    fn ids_round_trip_and_unknown_is_top() {
        for id in 0..VIEW_FACE_COUNT as u8 {
            assert_eq!(ViewFace::from_id(id).id(), id);
        }
        assert_eq!(ViewFace::from_id(6), ViewFace::Top);
        assert_eq!(ViewFace::from_id(255), ViewFace::Top);
    }

    // ── Cache ────────────────────────────────────

    #[test]
    fn cache_builds_once_and_clears() {
        let mut c = ViewCache::default();
        let pts = [(0.2, 0.5, 0.0), (0.4, 0.5, 0.3)];
        c.ensure(ViewFace::Top, pts.iter().copied(), std::iter::empty(), 12.0);
        assert!(c.face(ViewFace::Top).is_none(), "top is never cached");
        c.ensure(ViewFace::Front, pts.iter().copied(), pts.iter().copied(), 12.0);
        let f = c.face(ViewFace::Front).unwrap();
        assert_eq!(f.targets, vec![(0.2, 0.0), (0.4, -0.3)]);
        assert_eq!(f.heads.len(), 2);
        assert!((f.room.depth - 0.3).abs() < 1e-6 && (f.room.min_y + 0.3).abs() < 1e-6);
        c.clear();
        assert!(!c.is_cached(ViewFace::Front));
    }
}
