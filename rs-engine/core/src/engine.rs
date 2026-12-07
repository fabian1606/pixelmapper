// ── Engine ───────────────────────────────────────
//
// Render pipeline per frame (ADR §6.5):
//   1. tempo layers: base beat (piecewise BPM clock + tap nudges), then the
//      speed multiplier (speed_layer.rs) → effective beat and speed time,
//   2. base values from chasers (steps, timing per effect-editor plan §2.3),
//   3. effects: motion mask and textures on intensity channels (effects.rs),
//   4. for each modifier instance in list order: collect samples for its
//      signature (scalar channels / rgb heads / pan-tilt heads), compute
//      phase and seeds, run the plugin through `ModifierRuntime`, blend,
//   5. intensity: scale channels by their factor (master / group dimmers),
//   6. write the DMX buffer with per-channel range remapping,
//   7. output layers: fader overrides, then the highlight blink
//      (output_layers.rs, ADR 0005 D1) — `dmx_buffer` is the final output.
// Modifiers themselves live in content plugins; the core only orchestrates.
// Data layout and threading (million-channels work): chaser configs live in
// a compact store (chasers.rs: one evaluation per distinct timing per
// frame), static per-target data in `LayoutIndex` (layout.rs), effect
// plans in `EffectsCache` (effects.rs) and per-instance samples in
// `SampleCache` (modifiers.rs). Per-target / per-sample loops run in chunks
// on the native thread pool (par.rs) when `parallel` is set; the wasm32
// build runs them on one thread. Results are bit-identical either way.
// Effects and instances compute on the projection of the heads onto their
// view face (view faces plan, Phase 5): `views` caches the projected
// positions and a room per face in use; `top` uses the world x/y directly.

use std::collections::HashMap;

// Render internals (declared here so lib.rs stays untouched; files in src/).
#[path = "chasers.rs"]
pub mod chasers;
#[path = "chaser_cycles.rs"]
pub mod chaser_cycles;
#[path = "layout.rs"]
pub mod layout;
#[path = "modifiers.rs"]
mod modifiers;
#[path = "par.rs"]
pub mod par;
#[path = "layout_job.rs"]
mod layout_job;
pub use layout_job::{LayoutJob, PreparedLayout};

use crate::beat_clock::BeatClock;
use chasers::Chasers;
use chaser_cycles::CycleRules;
use crate::speed_layer::SpeedLayer;
use crate::distribution::Distribution;
use crate::effects::{render_effects, EffectDef, EffectsCache, EffectsFrame};
use crate::intensity::IntensityClasses;
use layout::LayoutIndex;
use modifiers::{read_pair, read_rgb, LayoutRefs, SampleCache};
use crate::output_layers::OutputLayers;
use par::Scatter;
use crate::phase::{phase_speed, speed_phase};
use crate::room::Room;
use crate::runtime::{ctx, FrameCtx, ModifierRuntime, NullRuntime, PluginRef};
use crate::signatures::{remap_range, ColorSystem, Signature};
use crate::timing::{chaser_step_position, length_in_unit};
use crate::types::{BlendMode, ChaserConfig, OutputMode, RenderTarget, SpeedConfig, SpeedMode};
use crate::view::{face_bit, ViewCache, ViewFace, VIEW_FACE_COUNT};

// ── Frame clock ──────────────────────────────────

/// Clock values of one frame (see `EffectEngine::render`).
#[derive(Debug, Clone, Copy)]
struct Clock {
    /// Wall time since the epoch (plugins' `TIME_MS`, trigger edges).
    time_ms: f32,
    /// Speed time: wall time scaled by the multiplier (time-mode phase).
    speed_ms: f32,
    /// Effective beat (beat-mode phase).
    beat_time: f32,
    base_bpm: f32,
    speed: f32,
}

// ── Layout input ─────────────────────────────────

/// One channel of the layout packet.
pub struct LayoutChannelEntry {
    pub dmx_index: usize,
    pub channel_type_id: u8,
    pub world_x: f32,
    pub world_y: f32,
    /// v1.3: height above the floor (normalized like x/y).
    pub world_z: f32,
    pub resolution: u8,
    pub fine_offsets: [usize; 2],
    pub range_min: u8,
    pub range_max: u8,
    pub head_index: u32,
}

/// One fixture of the layout packet.
pub struct LayoutEntry {
    pub group_index: usize,
    /// Stable hash of the fixture id (seeds).
    pub id_hash: u32,
    pub channels: Vec<LayoutChannelEntry>,
}

/// One chaser config shared by several channels.
pub struct ChannelEntry {
    pub dmx_indices: Vec<usize>,
    pub chaser: ChaserConfig,
}

/// Maps the binary channel type id to its name (seeds, debugging).
pub fn channel_type_name(id: u8) -> &'static str {
    match id {
        0 => "RED", 1 => "GREEN", 2 => "BLUE", 3 => "WHITE", 4 => "WARM_WHITE", 5 => "COOL_WHITE",
        6 => "AMBER", 7 => "UV", 8 => "CYAN", 9 => "MAGENTA", 10 => "YELLOW", 11 => "LIME",
        12 => "INDIGO", 13 => "DIMMER", 14 => "PAN", 15 => "TILT", 16 => "PANTILT_SPEED", 17 => "STROBE",
        18 => "STROBE_SPEED", 19 => "STROBE_DURATION", 20 => "ZOOM", 21 => "FOCUS", 22 => "IRIS", 23 => "FROST",
        24 => "BEAM_ANGLE", 25 => "BEAM_POSITION", 26 => "PRISM", 27 => "PRISM_ROTATION", 28 => "BLADE",
        29 => "COLOR_WHEEL", 30 => "COLOR_PRESET", 31 => "COLOR_TEMPERATURE", 32 => "GOBO_WHEEL",
        33 => "GOBO_SPIN", 34 => "EFFECT", 35 => "EFFECT_SPEED", 36 => "EFFECT_DURATION",
        37 => "SOUND_SENSITIVITY", 38 => "ROTATION", 39 => "SPEED", 40 => "TIME", 41 => "FOG",
        42 => "MAINTENANCE", 43 => "GENERIC", 44 => "CUSTOM",
        _ => "OTHER",
    }
}

/// Channel type ids used by signature readback.
mod ct {
    pub const DIMMER: u8 = 13;
}

/// FNV-1a of a channel type name (per-channel-type seed, as before).
pub(crate) fn channel_seed(type_id: u8) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for b in channel_type_name(type_id).as_bytes() {
        h = (h ^ (*b as u32)).wrapping_mul(0x01000193);
    }
    h
}

/// Murmur3 finalizer (seed mixing; also the texture unit seeds).
pub(crate) fn fmix32(mut h: u32) -> u32 {
    h ^= h >> 16;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2_ae35);
    h ^ (h >> 16)
}

/// Stable 24-bit seed of (fixture, head, instance).
pub(crate) fn sample_seed(id_hash: u32, head: usize, key: u32) -> u32 {
    fmix32(id_hash ^ (head as u32).wrapping_mul(0x9e37_79b1) ^ key.wrapping_mul(0x85eb_ca6b)) & 0x00ff_ffff
}

// ── Heads (rgb / pan-tilt targets) ───────────────

/// Color channels of a head (DMX indices in system order).
#[derive(Debug, Clone)]
pub struct HeadColor {
    pub system: ColorSystem,
    pub dmx: [usize; 4],
}

/// One head of a fixture with its signature-relevant channels.
#[derive(Debug, Clone)]
pub struct Head {
    pub group: usize,
    pub head: usize,
    pub head_count: usize,
    pub x: f32,
    pub y: f32,
    /// v1.3: height above the floor.
    pub z: f32,
    pub color: Option<HeadColor>,
    /// (coarse, optional fine) DMX indices.
    pub pan: Option<(usize, Option<usize>)>,
    pub tilt: Option<(usize, Option<usize>)>,
}

// ── Modifier instances ───────────────────────────

/// A modifier instance from the modifiers packet.
#[derive(Debug, Clone)]
pub struct ModifierInstance {
    /// Stable key (hash of the instance id); runtime instance id.
    pub key: u32,
    pub plugin: PluginRef,
    pub signature: Signature,
    pub output: OutputMode,
    pub blend: BlendMode,
    /// 0–1.
    pub strength: f32,
    pub speed: SpeedConfig,
    pub distribution: Distribution,
    /// Scalar target channel type ids (empty = all).
    pub channel_types: Vec<u8>,
    /// Targeted fixtures by group index (`None` = all).
    pub fixture_mask: Option<Vec<bool>>,
    pub params: Vec<f32>,
    /// View face the instance computes in (sample x/y, distribution, room).
    pub view: ViewFace,
    /// Set after a runtime error; cleared when plugin/params change.
    pub disabled: bool,
}

impl ModifierInstance {
    /// True when the instance applies to fixture `group`.
    pub fn targets_group(&self, group: usize) -> bool {
        self.fixture_mask.as_ref().map(|m| m.get(group).copied().unwrap_or(false)).unwrap_or(true)
    }
}

// ── Blending ─────────────────────────────────────

/// Blends one component (all values normalized 0–1). See ADR amendments A13
/// (bipolar, absolute) and A20 (scale).
pub fn blend(mode: BlendMode, output: OutputMode, prev: f32, base: f32, out: f32, strength: f32) -> f32 {
    let v = match output {
        OutputMode::Bipolar => {
            let mapped = base + strength * (out - 1.0) * 0.5;
            match mode {
                BlendMode::Add => prev + (mapped - base),
                BlendMode::Override => mapped,
                BlendMode::Multiply => prev * mapped,
                BlendMode::Max => prev.max(mapped),
                BlendMode::Min => prev.min(mapped),
            }
        }
        OutputMode::Scale => {
            // Level as a fraction of the programmed value (ADR A20).
            let factor = 1.0 - strength + strength * out.clamp(0.0, 1.0);
            let mapped = base * factor;
            match mode {
                BlendMode::Add => prev + (mapped - base),
                BlendMode::Override => mapped,
                BlendMode::Multiply => prev * factor,
                BlendMode::Max => prev.max(mapped),
                BlendMode::Min => prev.min(mapped),
            }
        }
        OutputMode::Absolute => {
            let mixed = match mode {
                BlendMode::Add => prev + out,
                BlendMode::Override => out,
                BlendMode::Multiply => prev * out,
                BlendMode::Max => prev.max(out),
                BlendMode::Min => prev.min(out),
            };
            prev + (mixed - prev) * strength
        }
    };
    if v.is_finite() { v.clamp(0.0, 1.0) } else { prev }
}

// ── Engine ───────────────────────────────────────

/// A layout delta moving more than 1 / this of the targets (and more than
/// `MOVE_PATCH_MAX` targets) drops the position caches (rebuilt in parallel
/// on the next frame) instead of patching them fixture by fixture.
const MOVE_REBUILD_FRACTION: usize = 4;
/// Moves of up to this many targets are always patched.
const MOVE_PATCH_MAX: usize = 4096;

pub struct EffectEngine {
    pub dmx_buffer: Vec<u8>,
    /// Chaser base values (0–255).
    pub base_buffer: Vec<f32>,
    /// Working values (0–255).
    pub render_buffer: Vec<f32>,
    pub clock: BeatClock,
    /// Global speed multiplier on top of the base beat (layer 2).
    pub speed: SpeedLayer,
    pub targets: Vec<RenderTarget>,
    pub heads: Vec<Head>,
    /// Fixture id hashes by group index.
    pub fixture_hashes: Vec<u32>,
    pub instances: Vec<ModifierInstance>,
    /// Motion/texture effects (packet 0x17, effect editor).
    pub effects: Vec<EffectDef>,
    /// Beat time of the last rendered frame (frame messages, timeline playhead).
    pub last_beat_time: f32,
    /// v1.3: bounding box of all channel positions (rebuilt on layout sync).
    pub room: Room,
    /// v1.3: meters per normalized world unit (layout packet header).
    pub meters_per_unit: f32,
    /// Projected positions and rooms per view face (cleared on layout sync,
    /// built for the faces in use before a frame renders).
    pub views: ViewCache,
    runtime: Box<dyn ModifierRuntime>,
    /// Chaser configs of the targets (compact store, chasers.rs).
    chasers: Chasers,
    /// Effect cycle per target (chaser_cycles.rs), from `effects` and the layout.
    chaser_rules: CycleRules,
    /// Static per-target tables of the layout (layout.rs).
    layout: LayoutIndex,
    /// Bumped on every layout sync (invalidates plans and sample caches).
    layout_rev: u64,
    /// Bumped whenever chaser slots may change (channel and layout syncs);
    /// a layout job taken before such a change recomputes its slot map.
    slot_rev: u64,
    /// Effect plans and scratch of the effects stage.
    effects_cache: EffectsCache,
    /// Samples with their static fields per modifier instance key.
    sample_caches: HashMap<u32, SampleCache>,
    /// Runtime outputs (scratch reused every frame).
    out: Vec<f32>,
    /// Head count of each target's fixture (scalar samples).
    target_head: Vec<usize>,
    /// Intensity factors (dmx index, 0..1) from master / group dimmers,
    /// applied after the modifiers. Channels not listed stay at full.
    intensity: Vec<(usize, f32)>,
    /// Every intensity slot is listed once (the stage may run in parallel).
    intensity_unique: bool,
    /// Intensity map and factors (packets 0x18 / 0x1D, ABI 12). A map
    /// without repeated slots is applied straight from the map and
    /// `intensity_table` (no per-slot list: a fader tick costs O(classes));
    /// otherwise `intensity` is rebuilt from them whenever either arrives.
    intensity_classes: IntensityClasses,
    /// Factor per class while the map is applied directly (`(false, _)` =
    /// at full, skipped); empty in list mode.
    intensity_table: Vec<(bool, f32)>,
    /// The map is applied directly (`intensity_table`), not through `intensity`.
    intensity_direct: bool,
    /// The intensity stage comes from map + factors (else from `set_intensity`).
    intensity_from_map: bool,
    /// Target range of every fixture by group index (layout delta 0x1C).
    fixture_ranges: Vec<layout::FixtureRange>,
    /// Run per-target loops on the thread pool (native builds; see par.rs).
    parallel: bool,
    /// Fader overrides + highlight written onto `dmx_buffer` after the remap
    /// (packets 0x19 / 0x1A; ADR 0005 D1).
    pub output: OutputLayers,
    /// Host wall clock (ms since the Unix epoch) of the next frame; drives
    /// the highlight blink phase (`set_wall_clock`).
    wall_ms: f64,
    /// Wall time of the last frame's stages (native builds; benchmarks).
    pub stage_times: StageTimes,
}

/// Wall time per render stage of the last frame in µs (native builds only;
/// zero on wasm32, which has no clock). Read by `render_bench --stages`.
#[derive(Debug, Clone, Copy, Default)]
pub struct StageTimes {
    pub chasers: f64,
    pub effects: f64,
    /// Plugin calls incl. writing the samples into plugin memory.
    pub plugins: f64,
    pub blend: f64,
    /// Intensity, DMX remap and output layers.
    pub output: f64,
}

/// Stage clock (native: `Instant`; wasm32: none, laps are 0).
#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Copy)]
struct Tick(std::time::Instant);

#[cfg(not(target_arch = "wasm32"))]
impl Tick {
    #[inline]
    fn now() -> Self {
        Tick(std::time::Instant::now())
    }
    /// µs since the last lap (or `now`); restarts the clock.
    #[inline]
    fn lap(&mut self) -> f64 {
        let now = std::time::Instant::now();
        let us = (now - self.0).as_secs_f64() * 1e6;
        self.0 = now;
        us
    }
}

/// Stage clock (wasm32: no clock).
#[cfg(target_arch = "wasm32")]
#[derive(Clone, Copy)]
struct Tick;

#[cfg(target_arch = "wasm32")]
impl Tick {
    #[inline]
    fn now() -> Self {
        Tick
    }
    #[inline]
    fn lap(&mut self) -> f64 {
        0.0
    }
}

impl Default for EffectEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl EffectEngine {
    /// Engine without a plugin runtime (modifiers are skipped).
    pub fn new() -> Self {
        Self::with_runtime(Box::new(NullRuntime))
    }

    /// Engine using `runtime` for modifiers.
    pub fn with_runtime(runtime: Box<dyn ModifierRuntime>) -> Self {
        Self {
            dmx_buffer: vec![0; 512],
            base_buffer: vec![0.0; 512],
            render_buffer: vec![0.0; 512],
            clock: BeatClock::new(120.0),
            speed: SpeedLayer::new(1.0),
            targets: Vec::new(),
            heads: Vec::new(),
            fixture_hashes: Vec::new(),
            instances: Vec::new(),
            effects: Vec::new(),
            last_beat_time: 0.0,
            room: Room::default(),
            meters_per_unit: 0.0,
            views: ViewCache::default(),
            runtime,
            chasers: Chasers::default(),
            chaser_rules: CycleRules::default(),
            layout: LayoutIndex::default(),
            layout_rev: 0,
            slot_rev: 0,
            effects_cache: EffectsCache::default(),
            sample_caches: HashMap::new(),
            out: Vec::new(),
            target_head: Vec::new(),
            intensity: Vec::new(),
            intensity_unique: true,
            intensity_classes: IntensityClasses::default(),
            intensity_table: Vec::new(),
            intensity_direct: false,
            intensity_from_map: false,
            fixture_ranges: Vec::new(),
            parallel: par::available(),
            output: OutputLayers::default(),
            wall_ms: 0.0,
            stage_times: StageTimes::default(),
        }
    }

    /// Runs the per-target loops on the native thread pool (default on
    /// native builds; no effect on wasm32). The output is identical either way.
    pub fn set_parallel(&mut self, parallel: bool) {
        self.parallel = parallel && par::available();
    }

    /// True when render loops run on the thread pool.
    pub fn parallel(&self) -> bool {
        self.parallel
    }

    /// Base tempo change at `at_ms` (ms since the clock epoch).
    pub fn set_bpm_at(&mut self, bpm: f32, at_ms: f32) {
        self.clock.set_bpm(bpm, at_ms);
    }

    /// Tempo change at the epoch (convenience; prefer `set_bpm_at`).
    pub fn set_bpm(&mut self, bpm: f32) {
        self.clock.set_bpm(bpm, 0.0);
    }

    /// Restarts the beat clock (new clock epoch).
    pub fn reset_clock(&mut self, bpm: f32) {
        self.clock.reset(bpm);
        self.speed.reset();
    }

    /// Requests a global speed multiplier at `now_ms`; it takes effect on the
    /// next common beat (see `SpeedLayer`).
    pub fn request_speed(&mut self, speed: f32, now_ms: f32) {
        let b = self.clock.beat_time(now_ms);
        self.speed.request(speed, b);
    }

    /// Active speed multiplier.
    pub fn speed(&self) -> f32 {
        self.speed.speed()
    }

    /// Base beats (the music) at `time_ms`.
    pub fn base_beat_time(&self, time_ms: f32) -> f32 {
        self.clock.beat_time(time_ms)
    }

    /// Speed time (ms, scaled by the multiplier) at `time_ms`.
    pub fn speed_time(&self, time_ms: f32) -> f32 {
        self.speed.time(time_ms)
    }

    /// Nudges the beat grid onto a tap at `tap_ms`, starting at `now_ms`.
    pub fn align_beat(&mut self, tap_ms: f32, now_ms: f32) {
        self.clock.align_to(tap_ms, now_ms);
    }

    /// Effective beats (base beat × speed) at `time_ms` (ms since the clock epoch).
    pub fn beat_time(&self, time_ms: f32) -> f32 {
        self.speed.beat(self.clock.beat_time(time_ms))
    }

    /// Single entry point for binary packets.
    pub fn dispatch_bin(&mut self, packet_type: u8, data: &[u8]) -> i32 {
        match packet_type {
            0x10 => {
                if data.len() < 4 { return -1; }
                self.set_bpm(f32::from_le_bytes([data[0], data[1], data[2], data[3]]));
                0
            }
            0x14 => crate::bin_protocol::parse_layout_bin(self, data),
            0x15 => crate::bin_protocol::parse_channels_bin(self, data),
            0x16 => crate::bin_protocol::parse_modifiers_bin(self, data),
            0x17 => crate::bin_protocol::parse_effects_bin(self, data),
            0x18 => crate::bin_protocol::parse_intensity_bin(self, data),
            0x19 => crate::bin_protocol::parse_overrides_bin(self, data),
            0x1A => crate::bin_protocol::parse_highlight_bin(self, data),
            // ABI 12: channel delta (same format as 0x15), layout delta,
            // intensity factors per class of the 0x18 map.
            0x1B => crate::bin_protocol::parse_channels_bin(self, data),
            0x1C => crate::bin_protocol::parse_layout_delta_bin(self, data),
            0x1D => crate::bin_protocol::parse_intensity_factors_bin(self, data),
            _ => -1,
        }
    }

    // ── Sync ─────────────────────────────────────

    // `sync_layout`, `layout_job`, `install_layout`: layout_job.rs.

    /// Moves existing fixtures (layout delta 0x1C): writes the new positions
    /// of their targets and updates what depends on positions (heads, room,
    /// clusters, view projections, effect plans and modifier samples). DMX
    /// slots, chaser slots and everything structural stay. Validates every
    /// record first (known fixture, its channel count): `false` = rejected,
    /// nothing changed. The result renders like a full `sync_layout` with
    /// the new positions.
    pub fn apply_layout_delta(&mut self, delta: &layout::LayoutDelta) -> bool {
        let Some(ranges) = delta.resolve(&self.fixture_ranges) else { return false };
        let (clusters_kept, moved) = layout::move_targets(&mut self.targets, &mut self.heads, &self.layout, &ranges, delta);
        self.room = Room::from_points(self.targets.iter().map(|t| (t.world_x, t.world_y)), self.meters_per_unit);
        // Projections, effect plans and modifier samples hold positions.
        let count = moved.target_count();
        if !clusters_kept || (count > MOVE_PATCH_MAX && count > self.targets.len() / MOVE_REBUILD_FRACTION) {
            // A cluster split changed (bit-identical neighbours appeared or
            // went away): re-derive the cluster tables. Large moves rebuild
            // too (one parallel rebuild beats patching most of the caches).
            if !clusters_kept {
                self.layout.rebuild_clusters(&self.targets);
            }
            self.views.clear();
            self.layout_rev += 1;
            self.sample_caches.clear();
            return true;
        }
        // Only the moved fixtures: their projections, cached effect values
        // and modifier samples (plus room-dependent fields when a room changed).
        let (targets, heads) = (&self.targets, &self.heads);
        self.views.update_moved(
            &moved.targets,
            |i| (targets[i].world_x, targets[i].world_y, targets[i].world_z),
            &moved.heads,
            |h| (heads[h].x, heads[h].y, heads[h].z),
            self.meters_per_unit,
        );
        let frame = EffectsFrame {
            targets: &self.targets,
            layout: &self.layout,
            fixture_hashes: &self.fixture_hashes,
            views: &self.views,
            beat_time: 0.0,
            time_ms: 0.0,
            parallel: false,
        };
        self.effects_cache.update_moved(self.layout_rev, &moved.clusters, &frame);
        let refs = LayoutRefs {
            targets: &self.targets,
            heads: &self.heads,
            layout: &self.layout,
            target_head: &self.target_head,
            fixture_hashes: &self.fixture_hashes,
            views: &self.views,
            room: self.room,
            buf_len: self.render_buffer.len(),
            parallel: self.parallel,
        };
        let layout_rev = self.layout_rev;
        self.sample_caches.retain(|_, c| !c.valid_at(layout_rev) || c.update_moved(&refs, &moved.targets, &moved.heads));
        true
    }

    /// Replaces the intensity factors (master / group dimmers). They scale
    /// the final values, so presets, chasers and modifiers keep running
    /// underneath and every output (DMX, preview) shows the dimmed level.
    pub fn set_intensity(&mut self, entries: Vec<(usize, f32)>) {
        self.intensity_direct = false;
        self.intensity_from_map = false;
        self.intensity_table.clear();
        self.intensity = entries.into_iter().map(|(i, f)| (i, f.clamp(0.0, 1.0))).collect();
        self.intensity_unique = unique_slots(self.intensity.iter().map(|e| e.0), self.render_buffer.len());
    }

    /// Replaces the intensity map (packet 0x18: every intensity slot with its
    /// class) and rebuilds the factor list from it and the last factors.
    pub fn set_intensity_map(&mut self, class_count: usize, map: Vec<(u32, u32)>) {
        self.intensity_classes.set_map(class_count, map);
        self.rebuild_intensity();
    }

    /// Replaces the factor per class (packet 0x1D, every fader tick) and
    /// rebuilds the factor list from the map.
    pub fn set_intensity_factors(&mut self, factors: Vec<f32>) {
        self.intensity_classes.factors = factors;
        self.rebuild_intensity();
    }

    /// Map + factors → what the intensity stage applies: entries at full
    /// (factor ≥ 1, or a class without factor) skipped, factors clamped
    /// like `set_intensity`. A map without repeated slots is applied
    /// directly (per-class table; every slot once, so the order is
    /// irrelevant and each slot gets the same single multiply as from the
    /// list); otherwise the explicit list in map order, as before. The
    /// uniqueness scan runs once per map (and buffer size), not per tick.
    pub(crate) fn rebuild_intensity(&mut self) {
        self.intensity_from_map = true;
        let len = self.render_buffer.len();
        if self.intensity_classes.map_unique(len) {
            self.intensity_direct = true;
            self.intensity_table = self.intensity_classes.class_table();
            self.intensity.clear();
            self.intensity_unique = true;
            return;
        }
        self.intensity_direct = false;
        self.intensity_table.clear();
        self.intensity_classes.entries_into(&mut self.intensity);
        self.intensity_unique = unique_slots(self.intensity.iter().map(|e| e.0), len);
    }

    /// Re-derives the intensity stage after the buffer length changed (layout install).
    pub(crate) fn refresh_intensity(&mut self) {
        if self.intensity_from_map {
            self.rebuild_intensity();
        } else {
            self.intensity_unique = unique_slots(self.intensity.iter().map(|e| e.0), self.render_buffer.len());
        }
    }

    /// Sets the host wall clock (ms since the Unix epoch) used by the next
    /// `render` for the highlight blink phase (see output_layers.rs). Hosts
    /// call it before every render; f64 keeps millisecond precision.
    pub fn set_wall_clock(&mut self, wall_ms: f64) {
        self.wall_ms = wall_ms;
    }

    /// Updates chaser configs of channels (a DMX slot shared by several
    /// targets updates the last of them, as before).
    pub fn sync_channels(&mut self, entries: Vec<ChannelEntry>) {
        // Targets given a config: their effect cycles are applied below.
        let mut assigned: Vec<usize> = Vec::new();
        let track = !self.chaser_rules.is_empty();
        for entry in &entries {
            // One arena range per entry, added on its first known slot.
            let mut slot = None;
            for &dmx in &entry.dmx_indices {
                let Some(&i) = self.layout.dmx_target.get(dmx) else { continue };
                if i == layout::NONE {
                    continue;
                }
                let s = *slot.get_or_insert_with(|| self.chasers.add(&entry.chaser));
                self.chasers.assign(i as usize, s);
                if track {
                    assigned.push(i as usize);
                }
            }
        }
        if track {
            self.chasers.retime(&self.chaser_rules, assigned.into_iter());
        }
        // Entries own their index and value lists: freed off this thread.
        par::drop_later(entries);
        self.chasers.maybe_compact();
        self.slot_rev += 1;
    }

    /// Replaces the modifier list. Prepares new or changed instances and
    /// releases removed ones; unchanged instances keep their runtime state.
    pub fn sync_modifiers(&mut self, next: Vec<ModifierInstance>) {
        let mut prepared = Vec::with_capacity(next.len());
        for mut inst in next {
            let unchanged = self
                .instances
                .iter()
                .find(|o| o.key == inst.key)
                .filter(|o| o.plugin == inst.plugin && o.params == inst.params);
            match unchanged {
                Some(old) => inst.disabled = old.disabled,
                None => inst.disabled = self.runtime.prepare(inst.key, inst.plugin, &inst.params).is_err(),
            }
            prepared.push(inst);
        }
        for old in &self.instances {
            if !prepared.iter().any(|n| n.key == old.key) {
                self.runtime.release(old.key);
            }
        }
        self.instances = prepared;
        // Samples of removed instances are no longer needed.
        let keys: std::collections::HashSet<u32> = self.instances.iter().map(|i| i.key).collect();
        self.sample_caches.retain(|k, _| keys.contains(k));
    }

    /// Replaces the effect list (packet 0x17). The chasers' effect cycles
    /// follow when the effects' types, masks or chaser cycles changed.
    pub fn sync_effects(&mut self, effects: Vec<EffectDef>) {
        let same = chaser_cycles::same_inputs(&self.effects, &effects);
        self.effects = effects;
        if !same {
            self.apply_chaser_cycles();
        }
    }

    /// Re-derives every target's effect cycle (chaser_cycles.rs) from the
    /// effects and the layout and retimes the chasers. Nothing to do while
    /// no effect carries chaser cycles, before or after.
    pub(crate) fn apply_chaser_cycles(&mut self) {
        let rules = CycleRules::build(&self.effects, &self.targets);
        if rules.is_empty() && self.chaser_rules.is_empty() {
            return;
        }
        self.chaser_rules = rules;
        if self.chasers.retime(&self.chaser_rules, 0..self.chasers.len()) {
            self.chasers.maybe_compact();
            self.slot_rev += 1;
        }
    }

    /// Re-enables disabled instances (e.g. after plugins were (re)loaded).
    pub fn retry_disabled(&mut self) {
        for i in 0..self.instances.len() {
            if self.instances[i].disabled {
                let (key, plugin) = (self.instances[i].key, self.instances[i].plugin);
                let params = self.instances[i].params.clone();
                self.instances[i].disabled = self.runtime.prepare(key, plugin, &params).is_err();
            }
        }
    }

    // ── Render helpers ───────────────────────────

    /// Chaser value of a target (effect-editor plan §2.3): the step at the
    /// layer clock (beat time + offset, or ms) with per-step lengths,
    /// playback and the common cycle. A step fades in from the previous step
    /// (in play order) over the fade duration, as before; a single step, a
    /// stopped chaser or a section without length is static.
    pub fn chaser_value(chaser: &ChaserConfig, time_ms: f32, beat_time: f32, bpm: f32) -> f32 {
        let step = |i: usize| *chaser.step_values.get(i).unwrap_or(&0.0);
        let active = chaser.active_edit_step.min(chaser.step_values.len().saturating_sub(1));
        if !chaser.is_playing || chaser.steps_count <= 1 {
            return step(active);
        }
        let Some(pos) = chaser_step_position(chaser, beat_time, time_ms) else {
            return step(active);
        };
        // Fade length in the step unit (beats or ms).
        let fade = length_in_unit(&chaser.fade_duration, chaser.step_duration.mode, bpm).max(0.0);
        let factor = if fade > 0.0 && pos.in_step < fade { pos.in_step / fade } else { 1.0 };
        step(pos.prev) + (step(pos.index) - step(pos.prev)) * factor
    }

    // ── Signature readback (live values, plan P3.15) ─────

    /// Normalized signature tuple of fixture `group`'s first head after the
    /// last render (padded to 3 components). Scalar reads the DIMMER channel,
    /// else the fixture's first channel. `None` when the fixture lacks the
    /// signature's channels.
    pub fn signature_values(&self, group: usize, signature: Signature) -> Option<[f32; 3]> {
        match signature {
            Signature::Scalar => {
                let mut chans = self.targets.iter().filter(|t| t.group_index == group && t.resolution > 0);
                let t = self.targets.iter()
                    .find(|t| t.group_index == group && t.resolution > 0 && t.channel_type_id == ct::DIMMER)
                    .or_else(|| chans.next())?;
                let v = self.render_buffer.get(t.dmx_index).copied()? / 255.0;
                Some([v, 0.0, 0.0])
            }
            Signature::Rgb => {
                let c = self.heads.iter().find(|h| h.group == group && h.color.is_some())?.color.as_ref()?;
                Some(read_rgb(self.render_buffer.as_slice(), c))
            }
            Signature::PanTilt => {
                let h = self.heads.iter().find(|h| h.group == group && h.pan.is_some() && h.tilt.is_some())?;
                let ((pc, pf), (tc, tf)) = (h.pan?, h.tilt?);
                Some([read_pair(self.render_buffer.as_slice(), pc, pf), read_pair(self.render_buffer.as_slice(), tc, tf), 0.0])
            }
        }
    }

    /// Normalized signature tuple of head `head` of fixture `group` after the
    /// last render (observation, ADR 0002 §6). Scalar reads the head's channel
    /// of type `channel_type` (`None` = DIMMER, else the head's first channel).
    pub fn head_signature_values(&self, group: usize, head: usize, signature: Signature, channel_type: Option<u8>) -> Option<[f32; 3]> {
        match signature {
            Signature::Scalar => {
                let on_head = |t: &&RenderTarget| t.group_index == group && t.head_index == head && t.resolution > 0;
                let wanted = channel_type.unwrap_or(ct::DIMMER);
                let t = self.targets.iter().filter(on_head).find(|t| t.channel_type_id == wanted)
                    .or_else(|| if channel_type.is_none() { self.targets.iter().find(on_head) } else { None })?;
                let v = self.render_buffer.get(t.dmx_index).copied()? / 255.0;
                Some([v, 0.0, 0.0])
            }
            Signature::Rgb => {
                let c = self.heads.iter().find(|h| h.group == group && h.head == head && h.color.is_some())?.color.as_ref()?;
                Some(read_rgb(self.render_buffer.as_slice(), c))
            }
            Signature::PanTilt => {
                let h = self.heads.iter().find(|h| h.group == group && h.head == head && h.pan.is_some() && h.tilt.is_some())?;
                let ((pc, pf), (tc, tf)) = (h.pan?, h.tilt?);
                Some([read_pair(self.render_buffer.as_slice(), pc, pf), read_pair(self.render_buffer.as_slice(), tc, tf), 0.0])
            }
        }
    }

    /// Reads `(group, head, signature id, channel type id or 255)` quads into
    /// `out` as 3 f32 each; unavailable tuples are NaN.
    pub fn read_head_signatures(&self, requests: &[u32], out: &mut Vec<f32>) {
        out.clear();
        for q in requests.chunks_exact(4) {
            let channel_type = if q[3] >= 255 { None } else { Some(q[3] as u8) };
            let v = Signature::from_id(q[2] as u8)
                .and_then(|sig| self.head_signature_values(q[0] as usize, q[1] as usize, sig, channel_type))
                .unwrap_or([f32::NAN; 3]);
            out.extend_from_slice(&v);
        }
    }

    /// Reads several `(group, signature id)` requests (flat pairs) into
    /// `out` as 3 f32 each; unavailable tuples are NaN.
    pub fn read_signatures(&self, requests: &[u32], out: &mut Vec<f32>) {
        out.clear();
        for pair in requests.chunks_exact(2) {
            let v = Signature::from_id(pair[1] as u8)
                .and_then(|sig| self.signature_values(pair[0] as usize, sig))
                .unwrap_or([f32::NAN; 3]);
            out.extend_from_slice(&v);
        }
    }

    // ── View faces ───────────────────────────────

    /// Builds the projection cache of every face an effect or an active
    /// instance uses (no-op once cached; `top` needs none).
    fn ensure_views(&mut self) {
        // Face set: every segment / texture face of every effect, plus the
        // face of every active instance.
        let effect_faces = self.effects.iter().fold(0u8, |a, e| a | e.faces());
        let faces = self.instances.iter().filter(|i| !i.disabled).fold(effect_faces, |a, i| a | face_bit(i.view));
        for face in (0..VIEW_FACE_COUNT as u8).filter(|id| faces & (1 << id) != 0).map(ViewFace::from_id) {
            if face == ViewFace::Top || self.views.is_cached(face) {
                continue;
            }
            self.views.ensure(
                face,
                self.targets.iter().map(|t| (t.world_x, t.world_y, t.world_z)),
                self.heads.iter().map(|h| (h.x, h.y, h.z)),
                self.meters_per_unit,
            );
        }
    }

    // ── Render ───────────────────────────────────

    /// Renders one frame at `time_ms` (ms since the clock epoch).
    pub fn render(&mut self, time_ms: f32, _delta_time_ms: f32) {
        let mut tick = Tick::now();
        self.stage_times = StageTimes::default();
        let parallel = self.parallel;
        par::fill(&mut self.dmx_buffer, 0, parallel);
        par::fill(&mut self.base_buffer, 0.0, parallel);
        par::fill(&mut self.render_buffer, 0.0, parallel);

        // Tempo layers: base beat → speed switch → effective beat / speed time.
        let base_beat = self.clock.beat_time(time_ms);
        self.speed.update(time_ms, base_beat);
        let beat_time = self.speed.beat(base_beat);
        let speed_ms = self.speed.time(time_ms);
        let base_bpm = self.clock.bpm();
        let speed = self.speed.speed();

        // 1. Base values from chasers (speed time; one beat = 60000 / base bpm of it).
        // Beat-unit steps follow the effective beat, ms-unit steps the speed time
        // (one beat = 60000 / base bpm of speed time). Each timing once, then
        // every target from its own step values.
        self.chasers.evaluate(speed_ms, beat_time, base_bpm, parallel);
        self.write_chaser_values(parallel);
        self.last_beat_time = beat_time;
        self.ensure_views();
        self.stage_times.chasers = tick.lap();

        // 2. Effects: motion mask and textures; the result is the modifiers' base.
        if !self.effects.is_empty() {
            let frame = EffectsFrame {
                targets: &self.targets,
                layout: &self.layout,
                fixture_hashes: &self.fixture_hashes,
                views: &self.views,
                beat_time,
                time_ms: speed_ms,
                parallel,
            };
            render_effects(&self.effects, &frame, &mut self.effects_cache, self.layout_rev, &mut self.render_buffer, sample_seed);
            par::copy(&mut self.base_buffer, &self.render_buffer, parallel);
        }
        self.stage_times.effects = tick.lap();

        // 3. Modifiers in list order.
        for idx in 0..self.instances.len() {
            if !self.instances[idx].disabled {
                self.render_instance(idx, Clock { time_ms, speed_ms, beat_time, base_bpm, speed });
            }
        }
        tick.lap();

        // 4. Intensity (master / group dimmers) on top of everything.
        if self.intensity_direct {
            // Straight from the map: every slot listed once (`map_unique`).
            if self.intensity_table.iter().any(|&(on, _)| on) {
                let buf = Scatter::new(&mut self.render_buffer);
                let (map, table) = (&self.intensity_classes.map, &self.intensity_table);
                par::for_chunks(map.len(), parallel, par::MIN_CHUNK, |range| {
                    for &(i, class) in &map[range] {
                        if let Some(&(true, f)) = table.get(class as usize) {
                            // SAFETY: `map_unique`: every slot is listed once and in bounds.
                            unsafe { buf.set(i as usize, buf.get(i as usize) * f) };
                        }
                    }
                });
            }
        } else if parallel && self.intensity_unique {
            let buf = Scatter::new(&mut self.render_buffer);
            let entries = &self.intensity;
            par::for_chunks(entries.len(), true, par::MIN_CHUNK, |range| {
                for &(i, f) in &entries[range] {
                    // SAFETY: `intensity_unique`: every slot is listed once (in bounds).
                    unsafe { buf.set(i, buf.get(i) * f) };
                }
            });
        } else {
            for &(i, f) in &self.intensity {
                if let Some(v) = self.render_buffer.get_mut(i) { *v *= f; }
            }
        }

        // 5. DMX output with per-channel range remap.
        self.write_output(parallel);

        // 6. Output layers (fader overrides, highlight): the final output.
        self.output.apply(&mut self.dmx_buffer, self.wall_ms);
        self.stage_times.output = tick.lap();
    }

    /// Writes every target's chaser value into the base and working buffers
    /// (in target order; parallel when no two targets share a slot).
    fn write_chaser_values(&mut self, parallel: bool) {
        let (dmx, chasers) = (&self.layout.dmx, &self.chasers);
        let len = self.render_buffer.len();
        if parallel && self.layout.unique_dmx {
            let base = Scatter::new(&mut self.base_buffer);
            let work = Scatter::new(&mut self.render_buffer);
            par::for_chunks(dmx.len(), true, par::MIN_CHUNK, |range| {
                for i in range {
                    let d = dmx[i] as usize;
                    if d >= len { continue; }
                    let v = chasers.value(i);
                    // SAFETY: `unique_dmx`: no other target writes slot `d`.
                    unsafe {
                        base.set(d, v);
                        work.set(d, v);
                    }
                }
            });
        } else {
            for i in 0..dmx.len() {
                let d = dmx[i] as usize;
                if d >= len { continue; }
                let v = chasers.value(i);
                self.base_buffer[d] = v;
                self.render_buffer[d] = v;
            }
        }
    }

    /// Writes the DMX output with every target's range remap.
    fn write_output(&mut self, parallel: bool) {
        let (dmx, range, work) = (&self.layout.dmx, &self.layout.range, &self.render_buffer);
        let len = self.dmx_buffer.len();
        if parallel && self.layout.unique_dmx {
            let out = Scatter::new(&mut self.dmx_buffer);
            par::for_chunks(dmx.len(), true, par::MIN_CHUNK, |r| {
                for i in r {
                    let d = dmx[i] as usize;
                    if d >= len { continue; }
                    // SAFETY: `unique_dmx`: no other target writes slot `d`.
                    unsafe { out.set(d, remap_range(work[d], range[i][0], range[i][1]) as u8) };
                }
            });
        } else {
            for i in 0..dmx.len() {
                let d = dmx[i] as usize;
                if d >= len { continue; }
                self.dmx_buffer[d] = remap_range(work[d], range[i][0], range[i][1]) as u8;
            }
        }
    }

    /// Runs one modifier instance and blends its output.
    fn render_instance(&mut self, idx: usize, clock: Clock) {
        let Clock { time_ms, speed_ms, beat_time, base_bpm, speed } = clock;
        let parallel = self.parallel;
        let inst = &self.instances[idx];
        // Samples with their static fields (rebuilt when targeting or layout changed).
        let mut cache = match self.sample_caches.remove(&inst.key) {
            Some(c) if c.valid_for(inst, self.layout_rev) => c,
            _ => {
                let refs = LayoutRefs {
                    targets: &self.targets,
                    heads: &self.heads,
                    layout: &self.layout,
                    target_head: &self.target_head,
                    fixture_hashes: &self.fixture_hashes,
                    views: &self.views,
                    room: self.room,
                    buf_len: self.render_buffer.len(),
                    parallel,
                };
                SampleCache::build(inst, &refs, self.layout_rev)
            }
        };
        if cache.is_empty() {
            self.sample_caches.insert(inst.key, cache);
            return;
        }
        // Effective tempo: the rate of `beat_time`.
        let bpm = base_bpm * speed;
        let arity = inst.signature.arity();
        // Phase on the speed layers; `TIME_MS` stays wall time (trigger edges use it).
        let sp = speed_phase(&inst.speed, speed_ms, beat_time);
        let mut fctx = FrameCtx::default();
        fctx.0[ctx::TIME_MS] = time_ms;
        fctx.0[ctx::BEAT_TIME] = beat_time;
        fctx.0[ctx::BPM] = bpm;
        let time_scale = if matches!(inst.speed.mode, SpeedMode::Time) { speed } else { 1.0 };
        fctx.0[ctx::PHASE_SPEED] = phase_speed(&inst.speed, bpm) * time_scale;
        fctx.0[ctx::ARITY] = arity as f32;
        fctx.0[ctx::SEED_LO] = (inst.key & 0xffff) as f32;
        fctx.0[ctx::SEED_HI] = (inst.key >> 16) as f32;
        fctx.0[ctx::STRENGTH] = inst.strength;
        fctx.0[ctx::TIME_PHASE] = sp;
        let room = cache.room;
        let (rank_count, group_count) = inst.distribution.frame_counts(cache.max_heads);
        fctx.0[ctx::RANK_COUNT] = rank_count as f32;
        fctx.0[ctx::DIST_GROUP_COUNT] = group_count as f32;
        fctx.0[ctx::SPREAD] = inst.distribution.spread_kind() as f32;
        fctx.0[ctx::HANDLE_ORIGIN_X] = inst.distribution.origin.0;
        fctx.0[ctx::HANDLE_ORIGIN_Y] = inst.distribution.origin.1;
        fctx.0[ctx::HANDLE_END_X] = inst.distribution.end.0;
        fctx.0[ctx::HANDLE_END_Y] = inst.distribution.end.1;
        fctx.0[ctx::WORLD_ASPECT] = room.aspect();
        fctx.0[ctx::WORLD_DEPTH] = room.depth;
        fctx.0[ctx::METERS_PER_UNIT] = room.meters_per_unit;

        // Per-frame sample fields (base = working value before this modifier):
        // written by the runtime straight into plugin memory when it can
        // (`render_fill`), else into the cache before `render`.
        let mut tick = Tick::now();
        let len = cache.samples.len() * arity;
        let writes_all = self.runtime.fill_writes_every_output();
        if !writes_all {
            self.out.clear();
        }
        // A runtime that writes every output overwrites the old values.
        self.out.resize(len, 0.0);
        self.out.truncate(len);
        let key = inst.key;
        let frame = cache.frame(inst, &self.heads, &self.render_buffer, sp);
        let result = match self.runtime.render_fill(key, &fctx, &frame, arity, &mut self.out, parallel) {
            Some(r) => r,
            None => {
                if writes_all {
                    // `render` gets the zeroed buffer as before.
                    self.out.fill(0.0);
                }
                cache.fill(inst, &self.heads, &self.render_buffer, sp, parallel);
                self.runtime.render(key, &fctx, &cache.samples, arity, &mut self.out)
            }
        };
        self.stage_times.plugins += tick.lap();
        if result.is_err() {
            self.instances[idx].disabled = true;
            self.sample_caches.insert(key, cache);
            return;
        }

        // Blend outputs into the working values.
        cache.blend(&self.instances[idx], &self.heads, &mut self.render_buffer, &self.base_buffer, &self.out, parallel);
        self.stage_times.blend += tick.lap();
        self.sample_caches.insert(key, cache);
    }
}

/// True when every slot of `slots` is below `len` and listed once.
fn unique_slots(slots: impl Iterator<Item = usize>, len: usize) -> bool {
    let mut seen = vec![false; len];
    for i in slots {
        match seen.get_mut(i) {
            Some(s) if !*s => *s = true,
            _ => return false,
        }
    }
    true
}

#[cfg(test)]
#[path = "engine_tests.rs"]
mod tests;
