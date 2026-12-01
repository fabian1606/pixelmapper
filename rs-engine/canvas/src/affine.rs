//! 2×2 fixture matrices of the projected canvas (view faces plan, Phase 3).
//!
//! A classic fixture arrives with `transform: [a, b, c, d]`, the projected
//! fixture-local x and y axes in world pixels per local pixel. It maps a
//! local point (x, y) to (a·x + c·y, b·x + d·y), the same layout as
//! femtovg's `Transform2D` (a top view without tilt is exactly
//! `[cos, sin, −sin, cos]` of the yaw). Pure math, no wasm, so it is unit
//! tested natively.

/// Linear part of a fixture transform: `[a, b, c, d]` (see module docs).
pub type Mat2 = [f32; 4];

/// The identity (kind fixtures: geometry already in world pixels).
pub const IDENTITY: Mat2 = [1.0, 0.0, 0.0, 1.0];

/// Minimum projected half thickness in world pixels. A fixture whose long
/// axis points at the camera collapses to a line or point; it is widened to
/// this so it stays visible and hit-testable.
pub const MIN_HALF_EXTENT: f32 = 3.0;

// ── Basics ──────────────────────────────────────────────────────────────────

/// Applies the matrix to a local vector.
pub fn apply(m: &Mat2, x: f32, y: f32) -> (f32, f32) {
    (m[0] * x + m[2] * y, m[1] * x + m[3] * y)
}

/// Determinant (0 = the matrix collapses the plane onto a line).
pub fn det(m: &Mat2) -> f32 {
    m[0] * m[3] - m[2] * m[1]
}

/// Maps a world vector back into the local frame (None for a singular matrix).
pub fn inverse_apply(m: &Mat2, x: f32, y: f32) -> Option<(f32, f32)> {
    let dt = det(m);
    if dt.abs() < 1e-9 {
        return None;
    }
    Some(((m[3] * x - m[2] * y) / dt, (-m[1] * x + m[0] * y) / dt))
}

/// Half extents of the axis-aligned box around the transformed local
/// rectangle ±hw × ±hh.
pub fn rect_half_extents(m: &Mat2, hw: f32, hh: f32) -> (f32, f32) {
    (m[0].abs() * hw + m[2].abs() * hh, m[1].abs() * hw + m[3].abs() * hh)
}

/// Vertical half extent of the transformed local ellipse with radii rx / ry.
pub fn ellipse_half_extent_y(m: &Mat2, rx: f32, ry: f32) -> f32 {
    ((m[1] * rx).powi(2) + (m[3] * ry).powi(2)).sqrt()
}

/// True when the matrix is a pure rotation (orthonormal, no mirror): the
/// classic top view without tilt/roll.
pub fn is_rotation(m: &Mat2) -> bool {
    let eps = 1e-3;
    let n1 = m[0] * m[0] + m[1] * m[1];
    let n2 = m[2] * m[2] + m[3] * m[3];
    let dot = m[0] * m[2] + m[1] * m[3];
    (n1 - 1.0).abs() < eps && (n2 - 1.0).abs() < eps && dot.abs() < eps && det(m) > 0.0
}

/// Largest stretch factor of the matrix (for culling margins).
pub fn max_scale(m: &Mat2) -> f32 {
    singular(m).0
}

// ── Degenerate matrices ─────────────────────────────────────────────────────

/// Singular values and vectors of a 2×2 matrix:
/// (σ1, σ2, v1, v2) with σ1 ≥ σ2 ≥ 0 and right singular vectors v1 ⟂ v2.
fn singular(m: &Mat2) -> (f32, f32, (f32, f32), (f32, f32)) {
    let p = m[0] * m[0] + m[1] * m[1];
    let r = m[2] * m[2] + m[3] * m[3];
    let q = m[0] * m[2] + m[1] * m[3];
    let mean = (p + r) / 2.0;
    let diff = (((p - r) / 2.0).powi(2) + q * q).sqrt();
    let l1 = mean + diff;
    let l2 = (mean - diff).max(0.0);
    // Eigenvector of MᵀM for λ1.
    let v1 = if q.abs() > 1e-12 {
        let (x, y) = (l1 - r, q);
        let n = (x * x + y * y).sqrt();
        (x / n, y / n)
    } else if p >= r {
        (1.0, 0.0)
    } else {
        (0.0, 1.0)
    };
    let v2 = (-v1.1, v1.0);
    (l1.sqrt(), l2.sqrt(), v1, v2)
}

/// Smallest `min_half` for which `regularize(m, hw, hh, min_half)` widens
/// the matrix (it is returned unchanged for every `min_half` ≤ this value);
/// infinity when no direction is foreshortened. Lets the renderer keep
/// per-fixture geometry static and rebuild only fixtures that collapse at
/// the current zoom.
pub fn collapse_threshold(m: &Mat2, hw: f32, hh: f32) -> f32 {
    let (s1, s2, v1, v2) = singular(m);
    let extent = |v: (f32, f32)| v.0.abs() * hw + v.1.abs() * hh;
    // Widening along v happens iff σ·e < min(min_half, e), i.e. only for
    // σ < 1 and then exactly when min_half > σ·e.
    let mut t = f32::INFINITY;
    for (s, v) in [(s1, v1), (s2, v2)] {
        let e = extent(v);
        if e > 0.0 && s < 1.0 { t = t.min(s * e); }
    }
    t
}

/// Widens a (nearly) degenerate matrix so the transformed rectangle
/// ±hw × ±hh is at least `min_half` thick in every direction (never thicker
/// than the unprojected rectangle). Matrices that need no widening are
/// returned unchanged, so a top view without tilt draws exactly as before.
pub fn regularize(m: &Mat2, hw: f32, hh: f32, min_half: f32) -> Mat2 {
    let (s1, s2, v1, v2) = singular(m);
    // Local half extent of the rectangle along a unit direction.
    let extent = |v: (f32, f32)| v.0.abs() * hw + v.1.abs() * hh;
    // Required stretch so the extent along v reaches min(min_half, extent).
    let floor = |v: (f32, f32)| {
        let e = extent(v);
        if e <= 0.0 { 0.0 } else { min_half.min(e) / e }
    };
    let s1n = s1.max(floor(v1));
    let s2n = s2.max(floor(v2));
    if s1n <= s1 && s2n <= s2 {
        return *m;
    }
    // Left singular vectors: u = M·v / σ, or a perpendicular when σ ≈ 0.
    let u1 = if s1 > 1e-6 {
        let (x, y) = apply(m, v1.0, v1.1);
        (x / s1, y / s1)
    } else {
        (1.0, 0.0)
    };
    let u2 = if s2 > 1e-6 {
        let (x, y) = apply(m, v2.0, v2.1);
        (x / s2, y / s2)
    } else {
        // Keep a mirrored matrix (bottom view) mirrored.
        let sign = if det(m) < 0.0 { -1.0 } else { 1.0 };
        (-u1.1 * sign, u1.0 * sign)
    };
    // M' = σ1'·u1·v1ᵀ + σ2'·u2·v2ᵀ in [a, b, c, d] layout.
    [
        s1n * u1.0 * v1.0 + s2n * u2.0 * v2.0,
        s1n * u1.1 * v1.0 + s2n * u2.1 * v2.0,
        s1n * u1.0 * v1.1 + s2n * u2.0 * v2.1,
        s1n * u1.1 * v1.1 + s2n * u2.1 * v2.1,
    ]
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn rot(deg: f32) -> Mat2 {
        let (s, c) = deg.to_radians().sin_cos();
        [c, s, -s, c]
    }

    #[test]
    fn rotation_is_unchanged_by_regularize() {
        for deg in [0.0, 30.0, 90.0, 217.0] {
            let m = rot(deg);
            assert_eq!(regularize(&m, 36.0, 4.0, MIN_HALF_EXTENT), m);
            assert!(is_rotation(&m));
        }
        // Small fixtures (thinner than the minimum) stay as they are.
        assert_eq!(regularize(&IDENTITY, 1.0, 1.0, MIN_HALF_EXTENT), IDENTITY);
    }

    #[test]
    fn rotation_extents_match_rotate_math() {
        let m = rot(30.0);
        let (s, c) = 30f32.to_radians().sin_cos();
        let (hx, hy) = rect_half_extents(&m, 10.0, 2.0);
        assert!((hx - (10.0 * c + 2.0 * s)).abs() < 1e-4);
        assert!((hy - (10.0 * s + 2.0 * c)).abs() < 1e-4);
    }

    #[test]
    fn collapsed_axis_gets_min_thickness() {
        // Local y axis points at the camera (tilt 90° in top view).
        let m: Mat2 = [1.0, 0.0, 0.0, 0.0];
        let r = regularize(&m, 36.0, 18.0, MIN_HALF_EXTENT);
        let (hx, hy) = rect_half_extents(&r, 36.0, 18.0);
        assert!((hx - 36.0).abs() < 1e-3);
        assert!((hy - MIN_HALF_EXTENT).abs() < 1e-3);
        assert!(inverse_apply(&r, 1.0, 1.0).is_some());
    }

    #[test]
    fn both_axes_on_one_line_get_min_thickness() {
        // Rolled 45° and tilted 90°: both local axes project onto the x axis.
        let k = std::f32::consts::FRAC_1_SQRT_2;
        let m: Mat2 = [k, 0.0, k, 0.0];
        let r = regularize(&m, 10.0, 10.0, MIN_HALF_EXTENT);
        let (_, hy) = rect_half_extents(&r, 10.0, 10.0);
        assert!(hy >= MIN_HALF_EXTENT - 1e-3);
        assert!(det(&r).abs() > 1e-6);
    }

    #[test]
    fn collapse_threshold_predicts_regularize() {
        let cases: [Mat2; 4] = [rot(30.0), [1.0, 0.0, 0.0, 0.0], [0.5, 0.2, -0.3, 1.1], [0.9, 0.0, 0.0, 0.05]];
        for m in cases {
            let t = collapse_threshold(&m, 36.0, 18.0);
            for min_half in [0.5f32, 1.0, 3.0, 6.0, 20.0, 60.0] {
                let widened = regularize(&m, 36.0, 18.0, min_half) != m;
                assert_eq!(widened, min_half > t, "m={m:?} min_half={min_half} t={t}");
            }
        }
    }

    #[test]
    fn inverse_roundtrip() {
        let m: Mat2 = [0.5, 0.2, -0.3, 1.1];
        let (x, y) = apply(&m, 3.0, -2.0);
        let (lx, ly) = inverse_apply(&m, x, y).unwrap();
        assert!((lx - 3.0).abs() < 1e-4 && (ly + 2.0).abs() < 1e-4);
    }
}
