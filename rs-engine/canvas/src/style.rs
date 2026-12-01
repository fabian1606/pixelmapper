//! Colours, alphas and sizes shared by the femtovg paths and the instanced
//! head pass (so both draw a fixture state identically).

use femtovg::Color;
use crate::types::{EffectRole, FixtureCanvasData};

/// Zoom from which the fixture names are drawn (unless `always_labels`).
pub const LABEL_MIN_SCALE: f32 = 1.5;

/// Alpha factor of the body of a fixture covered by a nearer one.
pub const OCCLUDED_ALPHA: f32 = 0.4;
/// Alpha of a muted (greyed out) fixture, light and label included.
pub const MUTED_ALPHA: f32 = 0.22;

/// Width of a classic fixture's border ring in screen px (2 / scale world px).
pub const RING_WIDTH_PX: f32 = 2.0;

/// Screen-px margin around a fixture's world bounds that covers everything
/// drawn in screen units: rings, pick marks and badges, handles and their
/// focus halo, the minimum polyline width and anti-aliasing.
pub const SCREEN_MARGIN_PX: f32 = 24.0;

/// Base alpha of a fixture: faint when muted.
pub fn base_alpha(f: &FixtureCanvasData) -> f32 {
    if f.muted { MUTED_ALPHA } else { 1.0 }
}

/// Dims a body color of an occluded fixture (alpha only).
pub fn dim_if(c: Color, occluded: bool) -> Color {
    if occluded { Color::rgbaf(c.r, c.g, c.b, c.a * OCCLUDED_ALPHA) } else { c }
}

/// Outline colour of a fixture. In assign mode the role wins: members in the
/// selection yellow, selected non-members almost black with a hint of yellow.
pub fn border_color(selected: bool, remote_color: Option<[u8; 3]>, role: EffectRole) -> Color {
    if role == EffectRole::Member {
        Color::rgba(251, 191, 36, 255) // --primary yellow (like the local selection)
    } else if role == EffectRole::Dimmed {
        Color::rgba(64, 52, 20, 255) // dimmed selection: nearly black, a touch of yellow
    } else if selected {
        Color::rgba(251, 191, 36, 255) // --primary yellow (local selection)
    } else if let Some([r, g, b]) = remote_color {
        Color::rgba(r, g, b, 200) // remote collaborator color
    } else {
        Color::rgba(255, 255, 255, 56) // 0.22 alpha white
    }
}

/// True when the outline is highlighted (selection, remote selection, effect role).
pub fn outline_highlighted(f: &FixtureCanvasData) -> bool {
    f.selected || f.remote_selection_color.is_some() || f.effect_role != EffectRole::None
}

/// Ring color of a classic fixture: the plain (unhighlighted) outline is
/// dimmed when a nearer fixture covers it; highlights stay at full strength.
pub fn ring_color(f: &FixtureCanvasData) -> Color {
    let c = border_color(f.selected, f.remote_selection_color, f.effect_role);
    dim_if(c, f.occluded && !outline_highlighted(f))
}

/// Colour → straight RGBA bytes (alpha rounded like femtovg's u8 colours).
pub fn color_bytes(c: Color) -> [u8; 4] {
    let q = |v: f32| (v * 255.0).round().clamp(0.0, 255.0) as u8;
    [q(c.r), q(c.g), q(c.b), q(c.a)]
}
