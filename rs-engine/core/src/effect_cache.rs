// ── Effect caches ────────────────────────────────
//
// Static and slowly changing parts of the effects stage, per effect plan
// cluster (effects.rs):
//   - `SegmentCache`: a segment's spatial position `s` of every cluster
//     (and the pattern reach and spot falloff); they depend only on the
//     position, fixture, head and the segment, so a frame only evaluates
//     the envelope at its progress,
//   - `TextureCache`: a texture's per-head seed and position, plus for
//     noise the jitter, the shaped values of the current random step pair
//     and the two Perlin slices around the current patch time. Steps and
//     slices are refreshed per cluster when the frame moved past them (a
//     slice advance by one reuses the upper slice), so no frame recomputes
//     everything at once.
// All cached values are produced by the same functions with the same
// arguments as the uncached path (`motion::mask`, `Texture::value`), so
// the factors are bit-identical. Caches are rebuilt when their segment /
// texture changes (compared every frame) or the plan is rebuilt.
// Random grouping never reaches these caches (it runs uncached, serially).

use std::collections::HashMap;
use std::ops::Range;

use crate::engine::layout::Cluster;
use crate::engine::par::{self, Scatter};
use crate::motion::Segment;
use crate::texture::{noise3_mix, noise3_slice, Noise, Texture, TextureKind};
use crate::types::RenderTarget;
use crate::view::{ViewCache, ViewFace};

/// Position of target `i` in `face` (same lookup as `effects::sample_points`).
#[inline]
pub(super) fn face_point(views: &ViewCache, face: ViewFace, i: usize, t: &RenderTarget) -> (f32, f32) {
    match views.face(face).and_then(|f| f.targets.get(i)) {
        Some(&p) => p,
        None if face == ViewFace::Top => (t.world_x, t.world_y),
        None => face.project(t.world_x, t.world_y, t.world_z),
    }
}

/// Layout data a cache is built from.
pub(super) struct ClusterRefs<'a> {
    /// Global cluster ids of the plan, in plan order.
    pub ids: &'a [u32],
    pub clusters: &'a [Cluster],
    pub targets: &'a [RenderTarget],
    pub views: &'a ViewCache,
    pub fixture_hashes: &'a [u32],
    pub parallel: bool,
}

impl ClusterRefs<'_> {
    /// The cluster at plan index `k`.
    #[inline]
    fn cluster(&self, k: usize) -> &Cluster {
        &self.clusters[self.ids[k] as usize]
    }

    /// Point of plan cluster `k` in `face`.
    #[inline]
    fn point(&self, k: usize, face: ViewFace) -> (f32, f32) {
        let i = self.cluster(k).first as usize;
        face_point(self.views, face, i, &self.targets[i])
    }
}

// ── Segments ─────────────────────────────────────

/// Static per-cluster values of one segment.
#[derive(Debug, Clone)]
pub(super) struct SegmentCache {
    /// The segment the values were built for.
    seg: Segment,
    spatial: Vec<f32>,
    /// Pattern segments: whether the cluster has a rank (else empty = all).
    reach: Vec<bool>,
    /// Spot segments: the falloff (else empty = 1).
    falloff: Vec<f32>,
}

impl SegmentCache {
    /// True when the cache was built for `seg`.
    pub fn matches(&self, seg: &Segment) -> bool {
        self.seg == *seg
    }

    /// Builds the values of `seg` for every plan cluster.
    pub fn build(seg: &Segment, r: &ClusterRefs) -> Self {
        let n = r.ids.len();
        let pattern = seg.kind == crate::motion::MotionKind::Pattern;
        let spot = seg.is_spot();
        let mut spatial = vec![0.0f32; n];
        let mut reach = vec![true; if pattern { n } else { 0 }];
        let mut falloff = vec![1.0f32; if spot { n } else { 0 }];
        let (reach_out, falloff_out) = (Scatter::new(&mut reach), Scatter::new(&mut falloff));
        par::for_slices(&mut spatial, r.parallel, 2048, |start, out| {
            // No random grouping here, so the permutation cache stays unused.
            let mut perms: HashMap<usize, Vec<u32>> = HashMap::new();
            for (j, s) in out.iter_mut().enumerate() {
                let k = start + j;
                let (v, has_rank, f) = Self::values(seg, r, k, &mut perms);
                *s = v;
                // SAFETY: chunks cover disjoint `k`.
                unsafe {
                    if pattern {
                        reach_out.set(k, has_rank);
                    }
                    if spot {
                        falloff_out.set(k, f);
                    }
                }
            }
        });
        SegmentCache { seg: seg.clone(), spatial, reach, falloff }
    }

    /// Static values of plan cluster `k`: spatial position (0 without a
    /// rank), whether it has one, spot falloff.
    #[inline]
    fn values(seg: &Segment, r: &ClusterRefs, k: usize, perms: &mut HashMap<usize, Vec<u32>>) -> (f32, bool, f32) {
        let c = r.cluster(k);
        let (x, y) = r.point(k, seg.view);
        let v = seg.spatial(x, y, c.group as usize, c.head as usize, perms);
        let falloff = if seg.is_spot() { seg.spot_falloff(x, y) } else { 1.0 };
        (v.unwrap_or(0.0), v.is_some(), falloff)
    }

    /// Recomputes the values of the plan clusters `ks` (moved by a layout
    /// delta): the same values `build` gives at the new positions.
    pub fn update(&mut self, r: &ClusterRefs, ks: Range<usize>) {
        let mut perms: HashMap<usize, Vec<u32>> = HashMap::new();
        for k in ks {
            let (v, has_rank, f) = Self::values(&self.seg, r, k, &mut perms);
            self.spatial[k] = v;
            if let Some(reach) = self.reach.get_mut(k) {
                *reach = has_rank;
            }
            if let Some(falloff) = self.falloff.get_mut(k) {
                *falloff = f;
            }
        }
    }

    /// Value of the segment at cluster `k` for eased progress `q`: exactly
    /// the per-sample part of `motion::mask`.
    #[inline]
    pub fn value(&self, seg: &Segment, q: f32, k: usize) -> f32 {
        if !self.reach.is_empty() && !self.reach[k] {
            return 0.0;
        }
        let v = seg.value_at(q, self.spatial[k]);
        if v > 0.0 { v * self.falloff.get(k).copied().unwrap_or(1.0) } else { 0.0 }
    }
}

// ── Textures ─────────────────────────────────────

/// Marker of "no cached step yet".
const NO_STEP: u64 = u64::MAX;

/// Per-cluster noise state (see the module header).
#[derive(Debug, Clone)]
struct NoiseCache {
    noise: Noise,
    jitter: Vec<f32>,
    /// Step index of the cached pair (`NO_STEP` = none).
    step: Vec<u64>,
    pair: Vec<(f32, f32)>,
    /// Patch point and the cached slices (at `slice_zf`, `slice_zf + 1`).
    patch: Vec<(f32, f32)>,
    slice_zf: Vec<f32>,
    slices: Vec<(f32, f32)>,
}

/// Per-cluster data of one texture.
#[derive(Debug, Clone)]
pub(super) struct TextureCache {
    /// The texture the data was built for.
    tex: Texture,
    /// Per-head seed (`seed_of(fixture hash, head, texture key)`).
    seeds: Vec<u32>,
    /// Point in the texture's face (anchor area, noise patches).
    points: Vec<(f32, f32)>,
    noise: Option<NoiseCache>,
}

impl TextureCache {
    /// True when the cache was built for `tex`.
    pub fn matches(&self, tex: &Texture) -> bool {
        self.tex == *tex
    }

    /// Builds the data of `tex` for every plan cluster.
    pub fn build(tex: &Texture, r: &ClusterRefs, seed_of: fn(u32, usize, u32) -> u32) -> Self {
        let n = r.ids.len();
        let mut seeds = vec![0u32; n];
        let mut points = vec![(0.0f32, 0.0f32); n];
        let points_out = Scatter::new(&mut points);
        par::for_slices(&mut seeds, r.parallel, 4096, |start, out| {
            for (j, s) in out.iter_mut().enumerate() {
                let k = start + j;
                let c = r.cluster(k);
                let hash = r.fixture_hashes.get(c.group as usize).copied().unwrap_or(0);
                *s = seed_of(hash, c.head as usize, tex.key);
                // SAFETY: chunks cover disjoint `k`.
                unsafe { points_out.set(k, r.point(k, tex.view)) };
            }
        });
        let noise = (tex.kind == TextureKind::Noise).then(|| {
            let noise = Noise::from_params(&tex.params);
            let jitter = seeds.iter().map(|&s| noise.jitter(s)).collect();
            let patch = if noise.has_patches() { points.iter().map(|&(x, y)| noise.patch_point(tex.key, x, y)).collect() } else { Vec::new() };
            NoiseCache { noise, jitter, step: vec![NO_STEP; n], pair: vec![(0.0, 0.0); n], slice_zf: vec![f32::NAN; patch.len()], slices: vec![(0.0, 0.0); patch.len()], patch }
        });
        TextureCache { tex: tex.clone(), seeds, points, noise }
    }

    /// Recomputes the position data of the plan clusters `ks` (moved by a
    /// layout delta): points, noise patch points, and drops their cached
    /// Perlin slices (rebuilt on the next frame as after `build`). Seeds,
    /// jitter and step pairs depend only on the fixture and head.
    pub fn update(&mut self, r: &ClusterRefs, ks: Range<usize>) {
        for k in ks {
            let (x, y) = r.point(k, self.tex.view);
            self.points[k] = (x, y);
            if let Some(nc) = self.noise.as_mut().filter(|nc| nc.noise.has_patches()) {
                nc.patch[k] = nc.noise.patch_point(self.tex.key, x, y);
                nc.slice_zf[k] = f32::NAN;
            }
        }
    }

    /// The texture's data for one frame's parallel chunks: per-head seeds,
    /// points and (noise) the per-cluster mutable state.
    pub fn frame(&mut self, beat_time: f32) -> TextureFrame<'_> {
        let noise = self.noise.as_mut().map(|nc| {
            let r = beat_time * nc.noise.rate();
            // `noise3` z split (same for every cluster).
            let (zf, t) = crate::texture::noise3_z(r * 0.35);
            NoiseFrame {
            noise: nc.noise,
            r,
            zf,
            t,
            jitter: &nc.jitter,
            patch: &nc.patch,
            step: Scatter::new(&mut nc.step),
            pair: Scatter::new(&mut nc.pair),
            slice_zf: Scatter::new(&mut nc.slice_zf),
            slices: Scatter::new(&mut nc.slices),
            }
        });
        TextureFrame { seeds: &self.seeds, points: &self.points, noise }
    }
}

/// One texture's cluster data during a frame (see `TextureCache::frame`).
pub(super) struct TextureFrame<'a> {
    pub seeds: &'a [u32],
    pub points: &'a [(f32, f32)],
    pub noise: Option<NoiseFrame<'a>>,
}

/// Noise state of one texture during one frame (see `noise_frame`).
pub(super) struct NoiseFrame<'a> {
    noise: Noise,
    r: f32,
    zf: f32,
    t: f32,
    jitter: &'a [f32],
    patch: &'a [(f32, f32)],
    step: Scatter<'a, u64>,
    pair: Scatter<'a, (f32, f32)>,
    slice_zf: Scatter<'a, f32>,
    slices: Scatter<'a, (f32, f32)>,
}

impl NoiseFrame<'_> {
    /// `Noise::value` of cluster `k` (seed `seed`) from the cached parts.
    ///
    /// # Safety
    /// No other thread may evaluate the same cluster `k` concurrently.
    #[inline]
    pub unsafe fn value(&self, k: usize, seed: u32) -> f32 {
        // Steps at the jittered time (same split as `Noise::steps`).
        let t = self.r + self.jitter[k];
        let kf = t.floor();
        let f = t - kf;
        let step = kf as i32 as u32;
        let (a, b) = unsafe {
            if self.step.get(k) != step as u64 {
                self.step.set(k, step as u64);
                self.pair.set(k, self.noise.step_pair(seed, step));
            }
            self.pair.get(k)
        };
        let v = self.noise.steps_from(a, b, f);
        if !self.noise.has_patches() {
            return v.clamp(0.0, 1.0);
        }
        // Patch slices at zf and zf + 1, advanced by one when possible.
        let (px, py) = self.patch[k];
        let (lo, hi) = unsafe {
            let cached = self.slice_zf.get(k);
            if cached.to_bits() != self.zf.to_bits() {
                let pair = if (cached + 1.0).to_bits() == self.zf.to_bits() {
                    (self.slices.get(k).1, noise3_slice(px, py, self.zf + 1.0))
                } else {
                    (noise3_slice(px, py, self.zf), noise3_slice(px, py, self.zf + 1.0))
                };
                self.slices.set(k, pair);
                self.slice_zf.set(k, self.zf);
            }
            self.slices.get(k)
        };
        let coh = noise3_mix(lo, hi, self.t) * 0.7 + 0.5;
        self.noise.blend_patch(v, coh)
    }
}
