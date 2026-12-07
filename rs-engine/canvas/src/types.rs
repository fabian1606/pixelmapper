use serde::{Deserialize, Serialize};

/// One COLOR-role DMX channel: its absolute 0-based DMX index plus the RGB of
/// its defined `colorValue` (e.g. red, amber, white). The renderer scales this
/// RGB by the channel's DMX value and adds it into the mix.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColorChannel {
    pub index: usize,
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

/// One COLOR_WHEEL-role channel: the DMX value SELECTS a color via a 256-entry
/// RGB lookup table (768 bytes, [r,g,b] per DMX value). Never scales brightness.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LutChannel {
    pub index: usize,
    pub lut: Vec<u8>,
}

/// One SHUTTER-role channel: 256-entry frequency table indexed by DMX value.
/// -1 = closed, 0 = open, >0 = strobe frequency in Hz.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShutterChannel {
    pub index: usize,
    pub freq: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FixtureBeam {
    pub id: String,
    #[serde(rename = "localX")]
    pub local_x: f32,
    #[serde(rename = "localY")]
    pub local_y: f32,
    /// COLOR-role channels for this beam (empty = no color channels present)
    #[serde(rename = "colorChannels", default)]
    pub color_channels: Vec<ColorChannel>,
    #[serde(rename = "dimmerIndex", default)]
    pub dimmer_index: Option<usize>,
    /// COLOR_WHEEL-role channels for this beam (dmx → slot color LUT)
    #[serde(rename = "colorLuts", default)]
    pub color_luts: Vec<LutChannel>,
    /// SHUTTER-role channels for this beam (dmx → open/closed/strobe-Hz LUT)
    #[serde(rename = "shutterChannels", default)]
    pub shutter_channels: Vec<ShutterChannel>,
    /// All DIMMER-role channel indices; factors multiply. Supersedes dimmerIndex
    /// when non-empty (dimmerIndex kept for payload back-compat).
    #[serde(rename = "dimmerIndices", default)]
    pub dimmer_indices: Vec<usize>,
    /// ID of the SVG element that this beam is mapped to (custom SVG fixtures only)
    #[serde(rename = "svgElementId", default)]
    pub svg_element_id: Option<String>,
    /// Fixture-kind beams: world-pixel positions of the physical emitters
    /// sharing this beam's color (e.g. the LEDs of one strip pixel group).
    /// When non-empty they are drawn instead of the `localX/localY` dot.
    #[serde(default)]
    pub emitters: Vec<[f32; 2]>,
    /// Emitter dot radius in world pixels (0 = default 4).
    #[serde(rename = "emitterRadius", default)]
    pub emitter_radius: f32,
}

// ── Fixture-kind primitives (ADR §5.6) ───────────────────────────────────────
//
// Fixture kinds compile into generic body primitives and handles. All
// coordinates arrive in WORLD pixels (the TS side applies the fixture's
// position and rotation); colors arrive resolved as RGBA bytes.

/// Stroke/fill of a body primitive (absent = not drawn).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BodyStyle {
    #[serde(default)]
    pub stroke: Option<[u8; 4]>,
    #[serde(default)]
    pub fill: Option<[u8; 4]>,
}

/// One drawable body primitive in world pixels.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum BodyPrimitive {
    Polyline {
        points: Vec<[f32; 2]>,
        #[serde(default)]
        closed: bool,
        width: f32,
        #[serde(default)]
        style: BodyStyle,
    },
    Polygon {
        points: Vec<[f32; 2]>,
        #[serde(default)]
        style: BodyStyle,
    },
    Circle {
        center: [f32; 2],
        radius: f32,
        #[serde(default)]
        style: BodyStyle,
    },
    Rect {
        /// [x, y, w, h]
        rect: [f32; 4],
        #[serde(default)]
        radius: f32,
        #[serde(default)]
        style: BodyStyle,
    },
}

/// An editable control point in world pixels.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandleData {
    pub id: String,
    pub x: f32,
    pub y: f32,
    /// 'vertex' | 'midpoint' | 'anchor' | 'rotate'
    pub role: String,
}

impl HandleData {
    /// Anchor handles are active whenever the fixture is selected; the
    /// others only in edit mode.
    pub fn active(&self, selected: bool, edit_mode: bool) -> bool {
        edit_mode || (selected && self.role == "anchor")
    }
}

// ── Effect focus ─────────────────────────────────────────────

/// Role of a fixture while an effect is focused in the effect timeline
/// (member mode): members get the selection yellow, selected fixtures outside
/// the effect a dimmed selection outline.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum EffectRole {
    /// No effect focused, or the fixture is neither member nor selected.
    #[default]
    None,
    /// Member of the focused effect.
    Member,
    /// Selected, but not a member of the focused effect.
    Dimmed,
}

// ── Pick marks ───────────────────────────────────────────────

/// Mark of a fixture in a pick view (e.g. "which fixture is this RDM
/// device?"). Every mark is the same ring — only its colour differs:
/// yellow = the current one, white = pickable; the badge adds "already
/// taken" (a taken fixture stays clearly pickable).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PickMark {
    /// No mark.
    #[default]
    None,
    /// Pickable and free: bright ring.
    Available,
    /// Pickable but already taken: bright ring + check badge.
    Taken,
    /// The current one (e.g. the fixture the blinking device is on): the
    /// same ring in the selection yellow.
    Current,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FixtureCanvasData {
    pub id: String,
    pub name: String,

    #[serde(rename = "worldX")]
    pub world_x: f32,

    #[serde(rename = "worldY")]
    pub world_y: f32,

    pub width: f32,
    pub height: f32,

    /// Projected fixture-local x and y axes `[a, b, c, d]` (world px per
    /// local px; see `affine.rs`). Top view without tilt = `[cos, sin,
    /// −sin, cos]` of the yaw. Kind fixtures send the identity.
    #[serde(default = "identity_transform")]
    pub transform: [f32; 4],

    /// Depth of the fixture origin along the view direction (normalized
    /// world units, smaller = closer to the camera). Drawn far → near; hit
    /// tests prefer the smallest depth.
    #[serde(default)]
    pub depth: f32,

    /// Covered by a nearer fixture (computed in `sync_fixtures`): the body
    /// is drawn dimmed, the light color is not.
    #[serde(skip)]
    pub occluded: bool,

    #[serde(default)]
    pub selected: bool,

    /// Greyed out (embedded views: e.g. fixtures that cannot be picked):
    /// the whole fixture, light and label, is drawn faint.
    #[serde(default)]
    pub muted: bool,

    /// Blinks white like the engine's Highlight (2 Hz, 50 % duty), drawn by
    /// the canvas per fixture — independent of DMX, so fixtures sharing
    /// addresses do not blink along (embedded views).
    #[serde(default)]
    pub highlighted: bool,

    /// Pick mark (ring / ring + badge), see `PickMark`.
    #[serde(default)]
    pub mark: PickMark,

    /// Generic edit mode (second click on a selected kind fixture with
    /// non-anchor handles): all handles are drawn and hit-testable.
    #[serde(rename = "editMode", default)]
    pub edit_mode: bool,

    /// Remote collaborator selection color [r, g, b] — None if not selected by a remote user
    #[serde(skip)]
    pub remote_selection_color: Option<[u8; 3]>,

    /// Role in the focused effect (set via `set_effect_focus`, not serialized).
    #[serde(skip)]
    pub effect_role: EffectRole,

    pub svg: Option<String>,

    #[serde(default)]
    pub beams: Vec<FixtureBeam>,

    #[serde(rename = "channelStart")]
    pub channel_start: usize,

    /// COLOR-role channels for single-beam / beamless fixtures
    #[serde(rename = "colorChannels", default)]
    pub color_channels: Vec<ColorChannel>,
    #[serde(rename = "dimmerIndex", default)]
    pub dimmer_index: Option<usize>,
    #[serde(rename = "colorLuts", default)]
    pub color_luts: Vec<LutChannel>,
    #[serde(rename = "shutterChannels", default)]
    pub shutter_channels: Vec<ShutterChannel>,
    #[serde(rename = "dimmerIndices", default)]
    pub dimmer_indices: Vec<usize>,

    /// Fixture-kind body primitives (world pixels). Non-empty → the fixture
    /// is drawn generically from primitives + beam emitters.
    #[serde(default)]
    pub body: Vec<BodyPrimitive>,

    /// Fixture-kind handles (world pixels).
    #[serde(default)]
    pub handles: Vec<HandleData>,

    /// Id of the focused handle (highlight ring; Delete target).
    #[serde(rename = "focusedHandle", default)]
    pub focused_handle: Option<String>,

    /// Record key of the scene payload (`sync_scene`; 0 for JSON syncs).
    #[serde(skip)]
    pub key: u32,
}

/// Serde default of `FixtureCanvasData::transform`.
fn identity_transform() -> [f32; 4] {
    crate::affine::IDENTITY
}

impl FixtureCanvasData {
    /// True for fixtures drawn from kind primitives.
    pub fn is_kind(&self) -> bool {
        !self.body.is_empty() || self.beams.iter().any(|b| !b.emitters.is_empty())
    }

    /// Body half sizes in local pixels (rectangle footprint, 18 × size).
    pub fn half_size(&self) -> (f32, f32) {
        (self.width * 18.0, self.height * 18.0)
    }

    /// The fixture matrix, widened so a collapsed fixture keeps at least
    /// `min_half` world px of thickness (unchanged when not degenerate).
    pub fn matrix(&self, min_half: f32) -> crate::affine::Mat2 {
        let (hw, hh) = self.half_size();
        crate::affine::regularize(&self.transform, hw, hh, min_half)
    }
}
