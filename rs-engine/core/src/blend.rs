// ── Element blend ────────────────────────────────
//
// How a motion segment or texture combines with the elements in the
// timeline rows below it (packet 0x17 v6, ABI 9). Rows stack like layers:
// the top row lies on top, so the engine composites bottom → top.
//
// Motion: the stack starts at 0 (no light) and every active segment blends
// its value `v` (strength × envelope × spot falloff) into it. With only
// `Add` this is the clamped sum of the segments (rule 24 before ABI 9).
// Texture: the stack starts at 1 (no change) and every active texture
// blends its gain `g = 1 − k × (1 − n)` into it; the motion mask is then
// scaled by the result. With only `Multiply` this is the product of the
// gains (rule 26 before ABI 9).

/// Blend mode of one element against the stack below it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ElementBlend {
    /// `below + v` (default of motion segments).
    #[default]
    Add,
    /// `below × v`: the element masks (motion: Intersect, applied to all
    /// concurrent content whatever its row; default of textures).
    Multiply,
    /// `below × (1 − v)`: the element cuts its shape out (motion: of all
    /// concurrent content whatever its row).
    Subtract,
    /// `max(below, v)`: the brighter value wins (motion: Union).
    Max,
    /// `min(below, v)`: the darker value wins.
    Min,
    /// `v`: the element replaces what lies below while it is active.
    Override,
}

impl ElementBlend {
    /// Wire id → blend (0 add, 1 multiply, 2 subtract, 3 max, 4 min,
    /// 5 override; unknown = add).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => ElementBlend::Multiply,
            2 => ElementBlend::Subtract,
            3 => ElementBlend::Max,
            4 => ElementBlend::Min,
            5 => ElementBlend::Override,
            _ => ElementBlend::Add,
        }
    }

    /// Blends `v` (0–1) onto `below` (0–1); the result is clamped to 0–1.
    pub fn apply(self, below: f32, v: f32) -> f32 {
        let v = v.clamp(0.0, 1.0);
        let out = match self {
            ElementBlend::Add => below + v,
            ElementBlend::Multiply => below * v,
            ElementBlend::Subtract => below * (1.0 - v),
            ElementBlend::Max => below.max(v),
            ElementBlend::Min => below.min(v),
            ElementBlend::Override => v,
        };
        out.clamp(0.0, 1.0)
    }
}

#[cfg(test)]
mod tests {
    use super::ElementBlend;

    #[test]
    fn wire_ids_round_trip() {
        let all = [
            ElementBlend::Add,
            ElementBlend::Multiply,
            ElementBlend::Subtract,
            ElementBlend::Max,
            ElementBlend::Min,
            ElementBlend::Override,
        ];
        for (id, mode) in all.iter().enumerate() {
            assert_eq!(ElementBlend::from_id(id as u8), *mode);
        }
        assert_eq!(ElementBlend::from_id(200), ElementBlend::Add);
    }

    #[test]
    fn apply_per_mode() {
        let eps = 1e-6;
        assert!((ElementBlend::Add.apply(0.75, 0.5) - 1.0).abs() < eps);
        assert!((ElementBlend::Multiply.apply(0.8, 0.5) - 0.4).abs() < eps);
        assert!((ElementBlend::Subtract.apply(0.8, 0.25) - 0.6).abs() < eps);
        assert!((ElementBlend::Max.apply(0.3, 0.6) - 0.6).abs() < eps);
        assert!((ElementBlend::Min.apply(0.3, 0.6) - 0.3).abs() < eps);
        assert!((ElementBlend::Override.apply(0.9, 0.2) - 0.2).abs() < eps);
    }
}
