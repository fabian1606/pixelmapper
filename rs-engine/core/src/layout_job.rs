// ── Layout jobs ──────────────────────────────────
//
// A full layout sync in two phases, so a host can build the expensive part
// off its render thread (at 1M channels: parse, targets, heads, layout
// index, plus the effect plans / caches, view projections and modifier
// samples the first frame would otherwise build: ~60–100 ms):
//   1. `EffectEngine::layout_job` (render thread, cheap): takes what the
//      build reads from the engine — the chaser slot of every old DMX slot,
//      the next layout revision and, for warm caches, copies of the effect
//      and modifier lists;
//   2. `LayoutJob::build` (any thread): everything that depends only on the
//      new layout; no engine access;
//   3. `EffectEngine::install_layout` (render thread, cheap): swaps the new
//      tables in. When the engine's layout or chaser slots changed since
//      step 1 (a host applied something in between), it recomputes the slot
//      map and drops the prebuilt caches, so the result always equals
//      `sync_layout` on the engine's current state.
// `sync_layout` itself runs the same three steps back to back (no cache
// warm-up), so both paths share one implementation. Frames rendered while a
// job builds use the complete old layout; the prebuilt caches are produced
// by the same functions the first frame would call and are validated on use
// like any other cache (an effect or instance changed meanwhile → rebuilt).

use std::collections::HashMap;
use std::sync::Arc;

use super::layout::{build_heads, FixtureRange, LayoutIndex};
use super::modifiers::{LayoutRefs, SampleCache};
use super::{chasers, par, sample_seed, EffectEngine, Head, LayoutEntry, ModifierInstance};
use crate::effects::{EffectDef, EffectsCache, EffectsFrame};
use crate::room::Room;
use crate::types::RenderTarget;
use crate::view::{face_bit, ViewCache, ViewFace, VIEW_FACE_COUNT};

/// Where the new layout comes from.
enum Source {
    /// A layout packet (0x14 payload), parsed by the job (shared: a host
    /// keeps the same bytes for its replay cache without a copy).
    Packet(Arc<Vec<u8>>),
    /// Parsed fixtures and their meters per world unit.
    Entries(Vec<LayoutEntry>, f32),
}

/// Effect and modifier lists the job prebuilds caches for.
struct Warm {
    effects: Vec<EffectDef>,
    instances: Vec<ModifierInstance>,
}

/// Engine state a layout build reads (step 1, see the module header).
pub struct LayoutJob {
    source: Source,
    /// Chaser slot of the last old target with a config, per old DMX slot.
    old_slots: Vec<(u32, u32)>,
    /// Engine revisions the job was taken at (`install_layout` checks them).
    base_layout_rev: u64,
    base_slot_rev: u64,
    parallel: bool,
    warm: Option<Warm>,
}

/// Caches built ahead of the first frame on the new layout.
struct WarmCaches {
    views: ViewCache,
    effects: EffectsCache,
    samples: HashMap<u32, SampleCache>,
}

/// A built layout, ready for `install_layout` (step 2's result).
pub struct PreparedLayout {
    meters_per_unit: f32,
    fixtures: usize,
    targets: Vec<RenderTarget>,
    heads: Vec<Head>,
    room: Room,
    layout: LayoutIndex,
    /// Chaser slot (timing, values) of every new target.
    slots: (Vec<u32>, Vec<u32>),
    fixture_hashes: Vec<u32>,
    fixture_ranges: Vec<FixtureRange>,
    target_head: Vec<usize>,
    /// DMX buffer length of the new layout.
    size: usize,
    base_layout_rev: u64,
    base_slot_rev: u64,
    caches: Option<WarmCaches>,
}

impl PreparedLayout {
    /// Number of fixtures (the dispatch result of the layout packet).
    pub fn fixtures(&self) -> usize {
        self.fixtures
    }
}

impl LayoutJob {
    /// True when the job prebuilds the first frame's caches.
    pub fn warms_caches(&self) -> bool {
        self.warm.is_some()
    }

    /// Builds the new layout (step 2; any thread). `None` when the packet
    /// does not parse (nothing changes, as a rejected dispatch).
    pub fn build(self) -> Option<PreparedLayout> {
        let (meters_per_unit, entries) = match self.source {
            Source::Packet(data) => crate::bin_protocol::parse_layout(&data)?,
            Source::Entries(entries, meters_per_unit) => (meters_per_unit, entries),
        };
        let fixtures = entries.len();
        let mut targets = Vec::with_capacity(entries.iter().map(|f| f.channels.len()).sum());
        let mut max_dmx = 0;
        let mut fixture_hashes: Vec<u32> = Vec::new();
        let mut fixture_ranges = Vec::new();
        for fixture in &entries {
            if fixture_hashes.len() <= fixture.group_index {
                fixture_hashes.resize(fixture.group_index + 1, 0);
            }
            fixture_hashes[fixture.group_index] = fixture.id_hash;
            // Target range of the fixture (layout deltas address it).
            FixtureRange::record(&mut fixture_ranges, fixture.group_index, targets.len(), fixture.channels.len());
            for ch in &fixture.channels {
                max_dmx = max_dmx.max(ch.dmx_index);
                targets.push(RenderTarget {
                    dmx_index: ch.dmx_index,
                    channel_type_id: ch.channel_type_id,
                    group_index: fixture.group_index,
                    head_index: ch.head_index as usize,
                    world_x: ch.world_x,
                    world_y: ch.world_y,
                    world_z: ch.world_z,
                    resolution: ch.resolution,
                    fine_offsets: ch.fine_offsets,
                    range_min: ch.range_min,
                    range_max: ch.range_max,
                });
            }
        }
        // The packet's per-fixture channel lists are freed off this thread.
        par::drop_later(entries);
        let size = (((max_dmx + 1) + 511) / 512 * 512).max(512);
        // Independent derived tables, built side by side on native.
        let parallel = self.parallel;
        let old = &self.old_slots;
        let ((heads, room), (layout, slots)) = par::join(
            parallel,
            || (build_heads(&targets), Room::from_points(targets.iter().map(|t| (t.world_x, t.world_y)), meters_per_unit)),
            || {
                let slots = new_slots(&targets, old);
                (LayoutIndex::build(&targets, size), slots)
            },
        );
        // Head count per fixture for scalar samples.
        let mut counts = vec![1usize; fixture_hashes.len()];
        for h in &heads {
            if let Some(c) = counts.get_mut(h.group) {
                *c = h.head_count;
            }
        }
        let target_head = targets.iter().map(|t| counts.get(t.group_index).copied().unwrap_or(1)).collect();
        let mut prepared = PreparedLayout {
            meters_per_unit,
            fixtures,
            targets,
            heads,
            room,
            layout,
            slots,
            fixture_hashes,
            fixture_ranges,
            target_head,
            size,
            base_layout_rev: self.base_layout_rev,
            base_slot_rev: self.base_slot_rev,
            caches: None,
        };
        if let Some(warm) = self.warm {
            prepared.caches = Some(warm_caches(&prepared, &warm, parallel));
        }
        Some(prepared)
    }
}

/// Chaser slot of every new target: the slot of the last old target with a
/// config on its DMX slot, else none.
fn new_slots(targets: &[RenderTarget], old: &[(u32, u32)]) -> (Vec<u32>, Vec<u32>) {
    targets.iter().map(|t| old.get(t.dmx_index).copied().unwrap_or((chasers::NONE, 0))).unzip()
}

/// Projections, effect plans / caches and modifier samples of `p` for the
/// given lists, as the first frame on the new layout builds them.
fn warm_caches(p: &PreparedLayout, warm: &Warm, parallel: bool) -> WarmCaches {
    let layout_rev = p.base_layout_rev + 1;
    // Every face an effect or an active instance uses (as `ensure_views`).
    let effect_faces = warm.effects.iter().fold(0u8, |a, e| a | e.faces());
    let faces = warm.instances.iter().filter(|i| !i.disabled).fold(effect_faces, |a, i| a | face_bit(i.view));
    let mut views = ViewCache::default();
    for face in (0..VIEW_FACE_COUNT as u8).filter(|id| faces & (1 << id) != 0).map(ViewFace::from_id) {
        views.ensure(face, p.targets.iter().map(|t| (t.world_x, t.world_y, t.world_z)), p.heads.iter().map(|h| (h.x, h.y, h.z)), p.meters_per_unit);
    }
    let frame = EffectsFrame {
        targets: &p.targets,
        layout: &p.layout,
        fixture_hashes: &p.fixture_hashes,
        views: &views,
        beat_time: 0.0,
        time_ms: 0.0,
        parallel,
    };
    let effects = EffectsCache::warm(&warm.effects, &frame, layout_rev, sample_seed);
    let refs = LayoutRefs {
        targets: &p.targets,
        heads: &p.heads,
        layout: &p.layout,
        target_head: &p.target_head,
        fixture_hashes: &p.fixture_hashes,
        views: &views,
        room: p.room,
        buf_len: p.size,
        parallel,
    };
    let samples = warm.instances.iter().filter(|i| !i.disabled).map(|i| (i.key, SampleCache::build(i, &refs, layout_rev))).collect();
    WarmCaches { views, effects, samples }
}

impl EffectEngine {
    /// Step 1 for a layout packet (0x14 payload): a job a host may build on
    /// another thread. With `warm`, the job also builds the first frame's
    /// caches for the current effects and modifiers. `packet` is a `Vec<u8>`
    /// or an `Arc<Vec<u8>>` the host shares with its replay cache.
    pub fn layout_job(&self, packet: impl Into<Arc<Vec<u8>>>, warm: bool) -> LayoutJob {
        self.job(Source::Packet(packet.into()), warm)
    }

    /// The job of `source` (see `layout_job`).
    fn job(&self, source: Source, warm: bool) -> LayoutJob {
        LayoutJob {
            source,
            old_slots: self.old_slots(),
            base_layout_rev: self.layout_rev,
            base_slot_rev: self.slot_rev,
            parallel: self.parallel,
            warm: warm.then(|| Warm { effects: self.effects.clone(), instances: self.instances.clone() }),
        }
    }

    /// Chaser slot of the last target with a config per DMX slot (reads the
    /// layout's DMX column, `targets[i].dmx_index` as u32, not the targets).
    fn old_slots(&self) -> Vec<(u32, u32)> {
        let mut old = vec![(chasers::NONE, 0u32); self.dmx_buffer.len()];
        for (i, &d) in self.layout.dmx.iter().enumerate() {
            let slot = self.chasers.slot(i);
            if slot.0 != chasers::NONE {
                if let Some(o) = old.get_mut(d as usize) {
                    *o = slot;
                }
            }
        }
        old
    }

    /// Step 3: installs a built layout; returns its fixture count. Equal to
    /// `sync_layout` of the same fixtures on the engine's current state
    /// (see the module header for a job that went stale).
    pub fn install_layout(&mut self, mut p: PreparedLayout) -> i32 {
        let current = p.base_layout_rev == self.layout_rev && p.base_slot_rev == self.slot_rev;
        if !current {
            // The engine changed since the job was taken: slots from the
            // current targets, no prebuilt caches.
            p.slots = new_slots(&p.targets, &self.old_slots());
            p.caches = None;
        }
        self.meters_per_unit = p.meters_per_unit;
        // The old tables are freed off this thread (tens of MB at 1M).
        let old = (
            std::mem::replace(&mut self.targets, p.targets),
            std::mem::replace(&mut self.heads, p.heads),
            std::mem::replace(&mut self.layout, p.layout),
            std::mem::replace(&mut self.target_head, p.target_head),
        );
        self.room = p.room;
        self.fixture_hashes = p.fixture_hashes;
        self.fixture_ranges = p.fixture_ranges;
        self.chasers.set_slots(p.slots.0, p.slots.1);
        // Effect members are per target: the carried slots get the cycles
        // of the new targets.
        self.apply_chaser_cycles();
        if self.dmx_buffer.len() != p.size {
            self.dmx_buffer.resize(p.size, 0);
            self.base_buffer.resize(p.size, 0.0);
            self.render_buffer.resize(p.size, 0.0);
        }
        // Effect plans and modifier samples refer to targets and heads.
        self.layout_rev += 1;
        self.slot_rev += 1;
        let old_caches = match p.caches {
            Some(c) => (std::mem::replace(&mut self.views, c.views), std::mem::replace(&mut self.effects_cache, c.effects), std::mem::replace(&mut self.sample_caches, c.samples)),
            // Projections depend on the positions: rebuilt on the next frame.
            None => (std::mem::take(&mut self.views), EffectsCache::default(), std::mem::take(&mut self.sample_caches)),
        };
        par::drop_in_background((old, old_caches));
        self.refresh_intensity();
        p.fixtures as i32
    }

    /// Rebuilds targets and heads from the layout (preserves chaser configs:
    /// a new target gets the config of the last old target on its DMX slot).
    pub fn sync_layout(&mut self, entries: Vec<LayoutEntry>) {
        let job = self.job(Source::Entries(entries, self.meters_per_unit), false);
        let prepared = job.build().expect("parsed entries always build");
        self.install_layout(prepared);
    }
}

// Tests: tests/layout_job.rs (public API, golden rig).
