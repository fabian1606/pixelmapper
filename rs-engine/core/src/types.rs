// ── Engine types ─────────────────────────────────

use serde::{Deserialize, Serialize};

/// How a modifier output is combined with the current value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum BlendMode {
    #[default]
    Add,
    Override,
    Multiply,
    Max,
    Min,
}

impl BlendMode {
    /// Wire id → blend mode (unknown → add).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => BlendMode::Override,
            2 => BlendMode::Multiply,
            3 => BlendMode::Max,
            4 => BlendMode::Min,
            _ => BlendMode::Add,
        }
    }
}

/// How a plugin's output is interpreted (manifest `output`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum OutputMode {
    /// Modulation in [−1, 1] (±2 with offsets), mapped by strength.
    #[default]
    Bipolar,
    /// Target value in [0, 1], mixed by blend mode with strength as amount.
    Absolute,
    /// Level in [0, 1] as a fraction of the programmed value (ADR A20):
    /// `mapped = base · (1 − strength + strength · v)`.
    Scale,
}

impl OutputMode {
    /// Wire id → output mode (0 bipolar, 1 absolute, 2 scale; unknown → bipolar).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => OutputMode::Absolute,
            2 => OutputMode::Scale,
            _ => OutputMode::Bipolar,
        }
    }
}

/// Unit of a layer's length (`infinite` was removed with ABI 2; the wire id
/// 2 is parsed as a beat length of 0 = static, see `bin_protocol.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SpeedMode {
    #[serde(rename = "time")]
    Time,
    #[serde(rename = "beat")]
    Beat,
}

/// How a layer repeats after one section (effect-editor plan §2.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum Playback {
    #[default]
    #[serde(rename = "loop")]
    Loop,
    #[serde(rename = "pingpong")]
    PingPong,
    #[serde(rename = "once-hold")]
    OnceHold,
}

impl Playback {
    /// Wire id → playback (0 loop, 1 pingpong, 2 once-hold; unknown → loop).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => Playback::PingPong,
            2 => Playback::OnceHold,
            _ => Playback::Loop,
        }
    }
}

/// Speed of a chaser step or modifier cycle.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct SpeedConfig {
    pub mode: SpeedMode,
    #[serde(rename = "timeMs")]
    pub time_ms: f32,
    #[serde(rename = "beatValue")]
    pub beat_value: f32,
    #[serde(rename = "beatOffset")]
    pub beat_offset: f32,
}

/// Programmed steps of one channel.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChaserConfig {
    #[serde(rename = "stepValues")]
    pub step_values: Vec<f32>,
    #[serde(rename = "stepsCount")]
    pub steps_count: usize,
    #[serde(rename = "activeEditStep")]
    pub active_edit_step: usize,
    #[serde(rename = "isPlaying")]
    pub is_playing: bool,
    #[serde(rename = "stepDuration")]
    pub step_duration: SpeedConfig,
    #[serde(rename = "fadeDuration")]
    pub fade_duration: SpeedConfig,
    /// v2: own length per step in `step_duration`'s unit (missing entries =
    /// `step_duration`'s length).
    #[serde(rename = "stepLengths", default)]
    pub step_lengths: Vec<f32>,
    /// v2: how the steps repeat.
    #[serde(default)]
    pub playback: Playback,
    /// v2: common restart length of the owning effect in `step_duration`'s
    /// unit (0 = none).
    #[serde(default)]
    pub cycle: f32,
    /// v4 (ABI 13): the steps' own section in `step_duration`'s unit as the
    /// host computes it (sum of the step lengths in f64, sent as f32; 0 =
    /// static: stopped, one step or no length). Effect cycles keep a longer
    /// own section (chaser_cycles.rs); nothing else reads it.
    #[serde(default)]
    pub section: f32,
}

/// One DMX channel slot known to the engine (from the layout packet).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RenderTarget {
    #[serde(rename = "dmxIndex")]
    pub dmx_index: usize,
    /// Binary channel type id (see `engine::channel_type_name`).
    #[serde(rename = "channelTypeId")]
    pub channel_type_id: u8,
    /// Fixture index in the layout.
    #[serde(rename = "groupIndex")]
    pub group_index: usize,
    /// Head (beam) index within the fixture.
    #[serde(rename = "headIndex")]
    pub head_index: usize,
    #[serde(rename = "worldX")]
    pub world_x: f32,
    #[serde(rename = "worldY")]
    pub world_y: f32,
    /// v1.3: height above the floor (normalized like x/y).
    #[serde(rename = "worldZ", default)]
    pub world_z: f32,
    /// 0 = fine byte of another channel, 1–3 = coarse channel resolution.
    pub resolution: u8,
    /// Absolute DMX indices of fine/ultra-fine bytes (`bin_protocol::NO_FINE_BYTE` = none).
    #[serde(rename = "fineOffsets")]
    pub fine_offsets: [usize; 2],
    #[serde(rename = "rangeMin")]
    pub range_min: u8,
    #[serde(rename = "rangeMax")]
    pub range_max: u8,
}

/// Spatial phase distribution (fanning direction) of a modifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EffectDirection {
    #[serde(rename = "NONE")]
    None,
    #[serde(rename = "LINEAR")]
    Linear,
    #[serde(rename = "RADIAL")]
    Radial,
    #[serde(rename = "SYMMETRICAL")]
    Symmetrical,
    #[serde(rename = "ANGULAR")]
    Angular,
}

impl EffectDirection {
    /// Wire id → direction (unknown → none).
    pub fn from_id(id: u8) -> Self {
        match id {
            1 => EffectDirection::Linear,
            2 => EffectDirection::Radial,
            3 => EffectDirection::Symmetrical,
            4 => EffectDirection::Angular,
            _ => EffectDirection::None,
        }
    }
}
