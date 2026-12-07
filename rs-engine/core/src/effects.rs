// ── Effects ──────────────────────────────────────
//
// Render stage of the effect editor's motion and texture layers
// (effect-editor plan §3.3). Runs after the chaser base values and before
// the legacy modifiers:
//   1. targets of an effect = its channel types on its fixtures (mask by
//      group index), every coarse channel one sample at its head position,
//   2. motion mask per sample (motion.rs),
//   3. the mask scales intensity channels only (color + dimmer, plan D7),
//   4. active textures scale the same channels (texture.rs); their
//      strength is weighted by the anchor (front = the summed mask,
//      space = the area rectangle).
// Other channel types pass through unchanged. View faces are per element
// (ABI 8): every motion segment and texture reads the target's projection
// onto its own face (`view.rs`); `top` reads the world x/y as before (an
// all-top effect is bit-identical to the engine before view faces), other
// faces read the engine's `ViewCache`. Segments in different faces still
// blend into one mask. Element blend modes (ABI 9, `blend.rs`): segments
// and textures arrive sorted bottom → top by timeline row; motion composites
// from 0, texture gains from 1, and the mask is scaled by the texture result.
// Texture units (ABI 12, packet 0x17 v8): a head the texture's unit table
// maps to a unit samples with the unit's seed, position and phase, so every
// head of a unit gets the same value; other heads keep the per-head seed at
// their own position. The anchor weight always uses the head's own point.
//
// Evaluation (million-channels work): the factor of a channel depends only
// on its fixture, head and position, never on the buffer, so it is computed
// once per layout cluster (`layout.rs`: e.g. the three channels of an RGB
// pixel) and then applied to every channel of the cluster the effect scales.
// Phase A (factors per cluster) runs in parallel chunks; phase B (scaling)
// too when the scaled slots are pairwise distinct (`coarse_disjoint`), else
// serially in target order. Which targets and clusters an effect touches is
// cached per effect (`EffectPlan`) until its filter or the layout changes.

use std::collections::HashMap;

#[path = "effect_cache.rs"]
mod cache;

use cache::{ClusterRefs, SegmentCache, TextureCache, TextureFrame};
use crate::distribution::Grouping;
use crate::engine::layout::{Cluster, LayoutIndex};
use crate::motion::{mask, MaskStack, Segment, SegmentProgress};
use crate::engine::par::{self, Scatter};
use crate::texture::{gain, sparkle, PreparedTexture, Texture, TextureKind};
use crate::timing::layer_progress;
use crate::types::{Playback, RenderTarget, SpeedConfig, SpeedMode};
use crate::view::{face_bit, FacePoints, ViewCache, ViewFace, VIEW_FACE_COUNT};

/// Highest intensity channel type id: RED (0) … INDIGO (12) and DIMMER (13).
pub const LAST_INTENSITY_TYPE: u8 = 13;

/// True for channel types the mask and textures scale (color + dimmer).
pub fn is_intensity(channel_type_id: u8) -> bool {
    channel_type_id <= LAST_INTENSITY_TYPE
}

/// Timing of one layer (motion or texture) as sent in packet 0x17.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LayerTiming {
    pub speed: SpeedConfig,
    pub playback: Playback,
    /// Common restart length in the layer's unit (0 = none).
    pub cycle: f32,
}

impl LayerTiming {
    /// Progress 0–1 of the layer (plan §2.3).
    pub fn progress(&self, beat_time: f32, time_ms: f32) -> f32 {
        layer_progress(&self.speed, self.playback, self.cycle, beat_time, time_ms)
    }
}

/// Motion and texture of one category on a fixture set (packet 0x17).
#[derive(Debug, Clone, PartialEq)]
pub struct EffectDef {
    /// FNV-1a of the effect id (texture seeds).
    pub key: u32,
    /// Channel types of the effect's category (empty = all).
    pub channel_types: Vec<u8>,
    /// Targeted fixtures by group index (`None` = all).
    pub fixture_mask: Option<Vec<bool>>,
    pub motion: LayerTiming,
    pub texture: LayerTiming,
    /// Common restart of the steps on the effect's channels, `[beats, ms]`
    /// (packet 0x17 v8; `None` = the effect leaves the chasers' cycles alone).
    /// See chaser_cycles.rs.
    pub chaser_cycle: Option<[f32; 2]>,
    pub segments: Vec<Segment>,
    pub textures: Vec<Texture>,
}

impl EffectDef {
    /// True when the effect applies to fixture `group`.
    pub fn targets_group(&self, group: usize) -> bool {
        self.fixture_mask.as_ref().map(|m| m.get(group).copied().unwrap_or(false)).unwrap_or(true)
    }

    /// True when the effect scales channel `t`.
    pub fn scales(&self, t: &RenderTarget) -> bool {
        t.resolution > 0
            && is_intensity(t.channel_type_id)
            && (self.channel_types.is_empty() || self.channel_types.contains(&t.channel_type_id))
            && self.targets_group(t.group_index)
    }

    /// Set of view faces its segments and textures compute in (`face_bit`).
    pub fn faces(&self) -> u8 {
        let segs = self.segments.iter().map(|s| face_bit(s.view));
        segs.chain(self.textures.iter().map(|t| face_bit(t.view))).fold(0, |a, b| a | b)
    }

    /// True when a segment uses random grouping (its permutation cache is
    /// shared over the frame, so such frames run serially, see `render_effects`).
    fn uses_random_grouping(&self) -> bool {
        self.segments.iter().any(|s| s.distribution.grouping == Grouping::Random && s.distribution.has_grouping())
    }
}

/// Position of target `i` in every face of `faces`: `top` = world x/y,
/// other faces from the cache (projected on the fly when not cached).
fn sample_points(views: &ViewCache, faces: u8, i: usize, t: &RenderTarget) -> FacePoints {
    let mut points = FacePoints::default();
    for id in 0..VIEW_FACE_COUNT as u8 {
        if faces & (1 << id) == 0 {
            continue;
        }
        let face = ViewFace::from_id(id);
        let p = match views.face(face).and_then(|f| f.targets.get(i)) {
            Some(&p) => p,
            None if face == ViewFace::Top => (t.world_x, t.world_y),
            None => face.project(t.world_x, t.world_y, t.world_z),
        };
        points.set(face, p);
    }
    points
}

/// Context of the effects stage (borrowed from the engine).
pub struct EffectsFrame<'a> {
    pub targets: &'a [RenderTarget],
    /// Static per-target tables of the layout (clusters, slots).
    pub layout: &'a LayoutIndex,
    /// Fixture id hashes by group index (texture seeds).
    pub fixture_hashes: &'a [u32],
    /// Projected target positions per view face (must hold every face an
    /// effect uses; missing faces project on the fly).
    pub views: &'a ViewCache,
    pub beat_time: f32,
    pub time_ms: f32,
    /// Run chunks on the thread pool (native).
    pub parallel: bool,
}

// ── Plans ────────────────────────────────────────

/// Targets and clusters one effect scales (cached until its filter or the
/// layout changes).
#[derive(Debug, Clone, Default)]
struct EffectPlan {
    /// Layout revision and filter the plan was built for.
    layout_rev: u64,
    channel_types: Vec<u8>,
    fixture_mask: Option<Vec<bool>>,
    /// Clusters with at least one scaled target, in target order.
    clusters: Vec<u32>,
    /// Scaled targets in target order.
    targets: Vec<u32>,
    /// Per scaled target: its index in `clusters`.
    target_slot: Vec<u32>,
    /// Scaled targets of plan cluster `k`: `targets[cluster_start[k]..cluster_start[k + 1]]`.
    cluster_start: Vec<u32>,
    /// Static per-cluster data of each segment / texture (by index in the
    /// effect; built on first use, see effect_cache.rs).
    segments: Vec<Option<SegmentCache>>,
    textures: Vec<Option<TextureCache>>,
}

impl EffectPlan {
    /// True when the plan still matches `effect` on layout `layout_rev`.
    fn matches(&self, effect: &EffectDef, layout_rev: u64) -> bool {
        self.layout_rev == layout_rev && self.channel_types == effect.channel_types && self.fixture_mask == effect.fixture_mask
    }

    /// Builds the plan of `effect`.
    fn build(effect: &EffectDef, targets: &[RenderTarget], layout: &LayoutIndex, layout_rev: u64) -> Self {
        let mut plan = EffectPlan {
            layout_rev,
            channel_types: effect.channel_types.clone(),
            fixture_mask: effect.fixture_mask.clone(),
            ..Default::default()
        };
        let mut last_cluster = u32::MAX;
        for (i, _) in targets.iter().enumerate().filter(|(_, t)| effect.scales(t)) {
            let c = layout.cluster_of[i];
            if c != last_cluster {
                plan.clusters.push(c);
                plan.cluster_start.push(plan.targets.len() as u32);
                last_cluster = c;
            }
            plan.targets.push(i as u32);
            plan.target_slot.push(plan.clusters.len() as u32 - 1);
        }
        plan.cluster_start.push(plan.targets.len() as u32);
        plan
    }
}

/// Per-effect plans and the scratch factors of the effects stage.
#[derive(Debug, Clone, Default)]
pub struct EffectsCache {
    plans: Vec<EffectPlan>,
    factors: Vec<f32>,
}

impl EffectsCache {
    /// Plans with every segment / texture cache of `effects` on layout
    /// `layout_rev` (`frame`: the new layout), built ahead of its first
    /// frame by the same functions `render_effects` uses.
    pub fn warm(effects: &[EffectDef], frame: &EffectsFrame, layout_rev: u64, seed_of: fn(u32, usize, u32) -> u32) -> Self {
        let plans = effects
            .iter()
            .map(|effect| {
                let mut plan = EffectPlan::build(effect, frame.targets, frame.layout, layout_rev);
                let refs = ClusterRefs { ids: &plan.clusters, clusters: &frame.layout.clusters, targets: frame.targets, views: frame.views, fixture_hashes: frame.fixture_hashes, parallel: frame.parallel };
                let segments = effect.segments.iter().map(|s| Some(SegmentCache::build(s, &refs))).collect();
                let textures = effect.textures.iter().map(|t| Some(TextureCache::build(t, &refs, seed_of))).collect();
                plan.segments = segments;
                plan.textures = textures;
                plan
            })
            .collect();
        EffectsCache { plans, factors: Vec::new() }
    }

    /// Layout delta without a changed cluster split: refreshes the segment
    /// and texture caches of the moved clusters (`clusters`: global cluster
    /// id ranges) in every plan of layout `layout_rev`, instead of dropping
    /// the plans. `frame` must hold the new positions and projections.
    pub fn update_moved(&mut self, layout_rev: u64, clusters: &[std::ops::Range<u32>], frame: &EffectsFrame) {
        for plan in self.plans.iter_mut().filter(|p| p.layout_rev == layout_rev) {
            let EffectPlan { clusters: ids, segments, textures, .. } = plan;
            let refs = ClusterRefs { ids, clusters: &frame.layout.clusters, targets: frame.targets, views: frame.views, fixture_hashes: frame.fixture_hashes, parallel: false };
            for r in clusters {
                // Plan clusters are in id order: the moved ones are one run.
                let ks = ids.partition_point(|&c| c < r.start)..ids.partition_point(|&c| c < r.end);
                if ks.is_empty() {
                    continue;
                }
                for c in segments.iter_mut().flatten() {
                    c.update(&refs, ks.clone());
                }
                for c in textures.iter_mut().flatten() {
                    c.update(&refs, ks.clone());
                }
            }
        }
    }
}

// ── Render ───────────────────────────────────────

/// Frame constants of one effect.
struct EffectFrame<'a> {
    effect: &'a EffectDef,
    motion_p: f32,
    active: &'a [PreparedTexture<'a>],
    time_mode: bool,
    faces: u8,
}

/// Factor of one cluster (mask × texture stack); `perms` caches random
/// grouping permutations (see `Distribution::sample`).
fn cluster_factor(
    ef: &EffectFrame,
    c: &Cluster,
    frame: &EffectsFrame,
    seed_of: fn(u32, usize, u32) -> u32,
    perms: &mut HashMap<usize, Vec<u32>>,
) -> f32 {
    let i = c.first as usize;
    let (group, head) = (c.group as usize, c.head as usize);
    let points = sample_points(frame.views, ef.faces, i, &frame.targets[i]);
    let m = mask(&ef.effect.segments, ef.motion_p, &points, group, head, perms);
    let mut factor = m;
    if factor > 0.0 {
        let hash = frame.fixture_hashes.get(group).copied().unwrap_or(0);
        // Texture stack bottom → top, starting at 1 (no change).
        let mut stack = 1.0f32;
        for tex in ef.active {
            // The texture's own face (area, noise position).
            let (x, y) = points.get(tex.tex.view);
            let k = tex.k * tex.tex.anchor_weight(x, y, m);
            if k <= 0.0 {
                continue; // no strength here: transparent
            }
            // Seed / point / phase of the head's unit, or of the head itself.
            let s = tex.tex.sample(group, head, x, y, || seed_of(hash, head, tex.tex.key));
            let n = tex.value(&s, frame.beat_time, frame.time_ms, ef.time_mode);
            stack = tex.tex.blend.apply(stack, gain(k, n));
        }
        factor = m * stack;
    }
    factor
}

/// Frame data of the cached factor path (one effect).
struct CachedFrame<'a> {
    effect: &'a EffectDef,
    /// Progress per segment (`None` = inactive this frame).
    eased: &'a [Option<SegmentProgress>],
    segs: &'a [&'a SegmentCache],
    texs: &'a [(&'a PreparedTexture<'a>, TextureFrame<'a>)],
    beat_time: f32,
    time_ms: f32,
    time_mode: bool,
}

impl CachedFrame<'_> {
    /// Factor of plan cluster `k`: `cluster_factor` from the caches.
    ///
    /// # Safety
    /// No other thread may evaluate cluster `k` concurrently (noise state).
    #[inline]
    unsafe fn factor(&self, k: usize) -> f32 {
        let segments = &self.effect.segments;
        let m = if segments.is_empty() {
            1.0
        } else {
            let mut stack = MaskStack::default();
            for (j, seg) in segments.iter().enumerate() {
                let Some(q) = self.eased[j] else { continue }; // inactive: transparent
                stack.add(seg.blend, self.segs[j].value(seg, q, k));
            }
            stack.finish()
        };
        let mut factor = m;
        if factor > 0.0 {
            // Texture stack bottom → top, starting at 1 (no change).
            let mut stack = 1.0f32;
            for (tex, data) in self.texs {
                let (x, y) = data.points[k];
                let strength = tex.k * tex.tex.anchor_weight(x, y, m);
                if strength <= 0.0 {
                    continue; // no strength here: transparent
                }
                let n = match (tex.tex.kind, &data.noise) {
                    // SAFETY: forwarded (cluster `k` is this chunk's).
                    (TextureKind::Noise, Some(noise)) => unsafe { noise.value(k, data.seeds[k]) },
                    // Sparkle needs only the seed (no sample point / phase).
                    (TextureKind::Sparkle, _) => tex.tex.sparkle_value(sparkle(&tex.tex.params, data.seeds[k], self.beat_time)),
                    // Wave, drifting noise: from the cached sample.
                    _ => tex.value(&data.sample(k), self.beat_time, self.time_ms, self.time_mode),
                };
                stack = tex.tex.blend.apply(stack, gain(strength, n));
            }
            factor = m * stack;
        }
        factor
    }
}

/// Applies every effect to `buf` (working values 0–255). `seed_of` gives the
/// per-head texture seed of (fixture hash, head, texture key).
/// `layout_rev` identifies the layout `frame.layout` was built from.
pub fn render_effects(
    effects: &[EffectDef],
    frame: &EffectsFrame,
    cache: &mut EffectsCache,
    layout_rev: u64,
    buf: &mut [f32],
    seed_of: fn(u32, usize, u32) -> u32,
) {
    cache.plans.resize_with(effects.len(), EffectPlan::default);
    // Random grouping shares one permutation cache over the whole frame (by
    // rank count): such frames run serially in the original order.
    let serial = effects.iter().any(EffectDef::uses_random_grouping);
    let parallel = frame.parallel && !serial;
    let mut frame_perms: HashMap<usize, Vec<u32>> = HashMap::new();
    let mut active: Vec<PreparedTexture> = Vec::new();
    // Index in `effect.textures` (and strength) of every active texture.
    let mut active_ids: Vec<(usize, f32)> = Vec::new();
    for (e, effect) in effects.iter().enumerate() {
        let motion_p = effect.motion.progress(frame.beat_time, frame.time_ms);
        let texture_p = effect.texture.progress(frame.beat_time, frame.time_ms);
        active.clear();
        active_ids.clear();
        for (j, t) in effect.textures.iter().enumerate() {
            if let Some(k) = t.strength_at(texture_p).filter(|k| *k > 0.0) {
                active.push(t.prepare(k));
                active_ids.push((j, k));
            }
        }
        if effect.segments.is_empty() && active.is_empty() {
            continue; // mask 1 and no texture: nothing changes
        }
        if !cache.plans[e].matches(effect, layout_rev) {
            cache.plans[e] = EffectPlan::build(effect, frame.targets, frame.layout, layout_rev);
        }
        let plan = &cache.plans[e];
        let ef = EffectFrame { effect, motion_p, active: &active, time_mode: effect.texture.speed.mode == SpeedMode::Time, faces: effect.faces() };

        // Phase A: one factor per cluster (every entry is written below).
        cache.factors.resize(plan.clusters.len(), 0.0);
        let clusters = &frame.layout.clusters;
        if serial {
            // Random grouping: the original per-sample evaluation, one
            // permutation cache over the frame.
            for (k, f) in cache.factors.iter_mut().enumerate() {
                *f = cluster_factor(&ef, &clusters[plan.clusters[k] as usize], frame, seed_of, &mut frame_perms);
            }
        } else {
            let plan = &mut cache.plans[e];
            let refs = ClusterRefs { ids: &plan.clusters, clusters, targets: frame.targets, views: frame.views, fixture_hashes: frame.fixture_hashes, parallel };
            // Segment / texture caches (built or rebuilt when changed).
            plan.segments.resize_with(effect.segments.len(), || None);
            for (j, seg) in effect.segments.iter().enumerate() {
                if !plan.segments[j].as_ref().is_some_and(|c| c.matches(seg)) {
                    plan.segments[j] = Some(SegmentCache::build(seg, &refs));
                }
            }
            plan.textures.resize_with(effect.textures.len(), || None);
            for &(j, _) in &active_ids {
                let tex = &effect.textures[j];
                if !plan.textures[j].as_ref().is_some_and(|c| c.matches(tex)) {
                    plan.textures[j] = Some(TextureCache::build(tex, &refs, seed_of));
                }
            }
            let eased: Vec<Option<SegmentProgress>> = effect.segments.iter().map(|s| s.progress(motion_p)).collect();
            let segs: Vec<&SegmentCache> = plan.segments.iter().map(|c| c.as_ref().expect("segment cache")).collect();
            // Active textures with their frame data, in stack order.
            let mut tex_frames: Vec<Option<TextureFrame>> = plan.textures.iter_mut().map(|c| c.as_mut().map(|c| c.frame(frame.beat_time))).collect();
            let mut texs: Vec<(&PreparedTexture, TextureFrame)> = Vec::with_capacity(active.len());
            for (a, &(j, _)) in active.iter().zip(&active_ids) {
                texs.push((a, tex_frames[j].take().expect("texture cache")));
            }
            let fc = CachedFrame { effect, eased: &eased, segs: &segs, texs: &texs, beat_time: frame.beat_time, time_ms: frame.time_ms, time_mode: ef.time_mode };
            let layout = frame.layout;
            if !parallel || layout.coarse_disjoint {
                // Phases A and B in one pass: each cluster's factor scales its
                // targets right away. Factors never read the buffer, and the
                // targets are scaled in target order (one chunk) or touch
                // pairwise distinct slots (`coarse_disjoint`), so the result
                // equals the two separate passes.
                let (targets, starts) = (&plan.targets, &plan.cluster_start);
                let out = Scatter::new(&mut *buf);
                par::for_chunks(starts.len() - 1, parallel, 1024, |range| {
                    for k in range {
                        // SAFETY: chunks cover disjoint clusters.
                        let factor = unsafe { fc.factor(k) };
                        for &i in &targets[starts[k] as usize..starts[k + 1] as usize] {
                            let i = i as usize;
                            // SAFETY: one chunk, or `coarse_disjoint` slots.
                            unsafe { scale_scatter(&out, layout.dmx[i] as usize, layout.fine[i], factor) };
                        }
                    }
                });
                continue;
            }
            par::for_slices(&mut cache.factors, parallel, 1024, |start, out| {
                for (j, f) in out.iter_mut().enumerate() {
                    // SAFETY: chunks cover disjoint clusters.
                    *f = unsafe { fc.factor(start + j) };
                }
            });
        }
        let plan = &cache.plans[e];

        // Phase B: scale every target of the plan by its cluster's factor.
        let factors = &cache.factors;
        let layout = frame.layout;
        if parallel && layout.coarse_disjoint {
            let out = Scatter::new(&mut *buf);
            par::for_chunks(plan.targets.len(), true, par::MIN_CHUNK, |range| {
                for k in range {
                    let i = plan.targets[k] as usize;
                    // SAFETY: `coarse_disjoint`: no other target writes these slots.
                    unsafe { scale_scatter(&out, layout.dmx[i] as usize, layout.fine[i], factors[plan.target_slot[k] as usize]) };
                }
            });
        } else {
            for k in 0..plan.targets.len() {
                let i = plan.targets[k] as usize;
                scale_channel(buf, layout.dmx[i] as usize, layout.fine[i], factors[plan.target_slot[k] as usize]);
            }
        }
    }
}

/// Multiplies a (coarse, optional fine) channel by `factor` (`fine` = the
/// fine slot inside the buffer or `layout::NONE`).
fn scale_channel(buf: &mut [f32], dmx: usize, fine: u32, factor: f32) {
    if (factor - 1.0).abs() < 1e-7 || dmx >= buf.len() {
        return;
    }
    let factor = factor.clamp(0.0, 1.0);
    if fine == crate::engine::layout::NONE {
        buf[dmx] *= factor;
        return;
    }
    // 16-bit: scale the combined value.
    let f = fine as usize;
    let v = (buf[dmx].clamp(0.0, 255.0) * 256.0 + buf[f].clamp(0.0, 255.0)) * factor;
    buf[dmx] = (v / 256.0).floor();
    buf[f] = (v - buf[dmx] * 256.0).round().clamp(0.0, 255.0);
}

/// `scale_channel` through a `Scatter` (parallel phase B).
///
/// # Safety
/// No other chunk may touch `dmx` or `fine` while this runs.
unsafe fn scale_scatter(buf: &Scatter<f32>, dmx: usize, fine: u32, factor: f32) {
    if (factor - 1.0).abs() < 1e-7 || dmx >= buf.len() {
        return;
    }
    let factor = factor.clamp(0.0, 1.0);
    unsafe {
        if fine == crate::engine::layout::NONE {
            buf.set(dmx, buf.get(dmx) * factor);
            return;
        }
        let f = fine as usize;
        let v = (buf.get(dmx).clamp(0.0, 255.0) * 256.0 + buf.get(f).clamp(0.0, 255.0)) * factor;
        let coarse = (v / 256.0).floor();
        buf.set(dmx, coarse);
        buf.set(f, (v - coarse * 256.0).round().clamp(0.0, 255.0));
    }
}

#[cfg(test)]
#[path = "effects_tests.rs"]
mod tests;
