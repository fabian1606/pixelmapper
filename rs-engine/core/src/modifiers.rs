// ── Modifier samples ─────────────────────────────
//
// Render step 4 (modifier instances) without rebuilding every sample every
// frame. Of the 20 sample fields only BASE0..2 (the working value before the
// instance) and PHASE (speed phase − spatial) change per frame; position,
// room uv, seeds, ranks, distribution values and group indices only change
// with the layout, the instance's targeting (signature, fixture mask,
// channel types), its distribution, its view face or its key. `SampleCache`
// keeps the samples of one instance with those fields filled and is rebuilt
// when any of them differs (checked every frame, so direct edits of
// `EffectEngine::instances` are seen too) or the layout revision changed.
//
// Per frame: a runtime that supports it (`render_fill`, wasmtime) gets the
// samples through `frame` and writes them, cached fields + BASE and PHASE,
// straight into plugin memory; otherwise `fill` writes BASE and PHASE into
// the cache (parallel chunks, reads only) and the runtime renders the
// cached samples. Either way all samples render in one call, `blend` writes the outputs
// back (parallel when the slots of different samples are pairwise distinct,
// `disjoint`, else serially in sample order). Every value is computed with
// the same operations as before, so the output is bit-identical.

use std::collections::HashMap;
use std::ops::Range;

use crate::distribution::Distribution;
use crate::engine::{blend, channel_seed, sample_seed, Head, HeadColor, ModifierInstance};
use crate::engine::layout::LayoutIndex;
use crate::engine::par::{self, Scatter};
use crate::room::Room;
use crate::runtime::{sample, Sample, SampleFill};
use crate::signatures::{from_dmx16, rgb_read, rgb_write, to_dmx16, ColorSystem, Signature};
use crate::types::{BlendMode, OutputMode, RenderTarget};
use crate::view::{FaceCache, ViewCache, ViewFace};

// ── Buffer access ────────────────────────────────

/// Indexed access to a working buffer: a plain slice (serial) or a
/// `Scatter` over disjoint slots (parallel chunks).
pub(crate) trait Slots {
    fn len(&self) -> usize;
    /// Element `i` (must be in bounds).
    fn at(&self, i: usize) -> f32;
    /// Writes element `i` (must be in bounds).
    fn put(&mut self, i: usize, v: f32);
}

impl Slots for [f32] {
    fn len(&self) -> usize {
        <[f32]>::len(self)
    }
    #[inline]
    fn at(&self, i: usize) -> f32 {
        self[i]
    }
    #[inline]
    fn put(&mut self, i: usize, v: f32) {
        self[i] = v;
    }
}

/// `Scatter` of a chunk whose slots no other chunk touches (`disjoint`).
struct Disjoint<'s, 'a>(&'s Scatter<'a, f32>);

impl Slots for Disjoint<'_, '_> {
    fn len(&self) -> usize {
        self.0.len()
    }
    #[inline]
    fn at(&self, i: usize) -> f32 {
        // SAFETY: only built for caches with `disjoint` slots.
        unsafe { self.0.get(i) }
    }
    #[inline]
    fn put(&mut self, i: usize, v: f32) {
        // SAFETY: only built for caches with `disjoint` slots.
        unsafe { self.0.set(i, v) }
    }
}

/// Normalized value of a (coarse, fine) pair in `buf`.
pub(crate) fn read_pair<B: Slots + ?Sized>(buf: &B, coarse: usize, fine: Option<usize>) -> f32 {
    match fine {
        Some(f) if f < buf.len() => from_dmx16(buf.at(coarse).clamp(0.0, 255.0) as u8, buf.at(f).clamp(0.0, 255.0) as u8),
        _ => (if coarse < buf.len() { buf.at(coarse) } else { 0.0 }) / 255.0,
    }
}

/// Writes a normalized value to a (coarse, fine) pair.
pub(crate) fn write_pair<B: Slots + ?Sized>(buf: &mut B, coarse: usize, fine: Option<usize>, v: f32) {
    match fine {
        Some(f) if f < buf.len() => {
            let (c, fb) = to_dmx16(v);
            buf.put(coarse, c as f32);
            buf.put(f, fb as f32);
        }
        _ => {
            if coarse < buf.len() {
                buf.put(coarse, (v * 255.0).clamp(0.0, 255.0));
            }
        }
    }
}

/// RGB of a head from `buf` (normalized).
pub(crate) fn read_rgb<B: Slots + ?Sized>(buf: &B, c: &HeadColor) -> [f32; 3] {
    let mut vals = [0.0f32; 4];
    for k in 0..c.system.channel_count() {
        vals[k] = (if c.dmx[k] < buf.len() { buf.at(c.dmx[k]) } else { 0.0 }) / 255.0;
    }
    rgb_read(c.system, &vals)
}

// ── Sample references ────────────────────────────

/// What a collected sample refers to.
#[derive(Debug, Clone, Copy)]
enum SampleRef {
    /// Scalar: DMX slot of the target.
    Channel(u32),
    /// rgb / panTilt: head index.
    Head(u32),
}

/// DMX slots of an rgb sample's head (`HeadColor` in 20 bytes): the per-frame
/// loops read these instead of the head (≈ 140 bytes, several cache lines).
#[derive(Debug, Clone, Copy)]
struct RgbSlots {
    dmx: [u32; 4],
    system: ColorSystem,
}

impl RgbSlots {
    /// The slots of `c` (`None` when one does not fit in u32: such a head
    /// keeps the generic path).
    fn of(c: &HeadColor) -> Option<Self> {
        let mut dmx = [0u32; 4];
        for (d, &s) in dmx.iter_mut().zip(&c.dmx) {
            *d = u32::try_from(s).ok()?;
        }
        Some(RgbSlots { dmx, system: c.system })
    }

    /// `read_rgb` of these slots in `buf`.
    #[inline(always)]
    fn read<B: Slots + ?Sized>(&self, buf: &B) -> [f32; 3] {
        let mut vals = [0.0f32; 4];
        for k in 0..self.system.channel_count() {
            let d = self.dmx[k] as usize;
            vals[k] = (if d < buf.len() { buf.at(d) } else { 0.0 }) / 255.0;
        }
        rgb_read(self.system, &vals)
    }
}

// ── Cache ────────────────────────────────────────

/// Static inputs of the samples (cache validation).
#[derive(Debug, Clone, PartialEq)]
struct Targeting {
    layout_rev: u64,
    key: u32,
    signature: Signature,
    fixture_mask: Option<Vec<bool>>,
    channel_types: Vec<u8>,
    distribution: Distribution,
    view: ViewFace,
}

impl Targeting {
    /// True when `inst` on layout `layout_rev` has these inputs (no clones).
    fn matches(&self, inst: &ModifierInstance, layout_rev: u64) -> bool {
        self.layout_rev == layout_rev
            && self.key == inst.key
            && self.signature == inst.signature
            && self.view == inst.view
            && self.fixture_mask == inst.fixture_mask
            && self.channel_types == inst.channel_types
            && self.distribution == inst.distribution
    }
}

/// Layout data a cache is built from (borrowed from the engine).
pub(crate) struct LayoutRefs<'a> {
    pub targets: &'a [RenderTarget],
    pub heads: &'a [Head],
    pub layout: &'a LayoutIndex,
    /// Head count of each target's fixture.
    pub target_head: &'a [usize],
    pub fixture_hashes: &'a [u32],
    pub views: &'a ViewCache,
    /// Room of the layout (`top` face).
    pub room: Room,
    pub buf_len: usize,
    pub parallel: bool,
}

/// Samples of one instance with their static fields (module header).
pub(crate) struct SampleCache {
    targeting: Targeting,
    refs: Vec<SampleRef>,
    /// Source of every sample: its target (scalar) or head index, ascending
    /// (layout deltas find the moved samples by it).
    src: Vec<u32>,
    pub samples: Vec<Sample>,
    pub max_heads: usize,
    pub room: Room,
    /// Slots of different samples are pairwise distinct and in bounds.
    disjoint: bool,
    /// rgb instances: the color slots of every sample (`RgbSlots`); empty
    /// for other signatures or when a slot does not fit in u32.
    rgb: Vec<RgbSlots>,
}

impl SampleCache {
    /// True when the cache still fits `inst` on layout `layout_rev`.
    pub fn valid_for(&self, inst: &ModifierInstance, layout_rev: u64) -> bool {
        self.targeting.matches(inst, layout_rev)
    }

    /// True when the cache was built on layout `layout_rev` (a stale one is
    /// rebuilt on use anyway).
    pub fn valid_at(&self, layout_rev: u64) -> bool {
        self.targeting.layout_rev == layout_rev
    }

    /// True when the instance has no samples (nothing to render).
    pub fn is_empty(&self) -> bool {
        self.refs.is_empty()
    }

    /// Collects the samples of `inst` and fills their static fields (same
    /// order and values as the per-frame build before the cache).
    pub fn build(inst: &ModifierInstance, l: &LayoutRefs, layout_rev: u64) -> Self {
        let refs = collect(inst, l);

        // Rank of each targeted fixture (groupIndex) and their count.
        let group_total = l.fixture_hashes.len();
        let mut group_rank = vec![-1i32; group_total];
        let mut group_count = 0;
        for (g, rank) in group_rank.iter_mut().enumerate() {
            if inst.targets_group(g) {
                *rank = group_count;
                group_count += 1;
            }
        }

        // View face: projected positions and room (top = world x/y and the layout room).
        let face = l.views.face(inst.view);
        let room = face.map(|f| f.room).unwrap_or(l.room);
        let place = Placement { view: inst.view, distribution: &inst.distribution, face, room };

        let mut samples = vec![Sample::default(); refs.len()];
        // Max head count per chunk (combined below; max is order-independent).
        let mut chunk_heads: Vec<usize> = Vec::new();
        let chunk_heads_lock = std::sync::Mutex::new(&mut chunk_heads);
        par::for_slices(&mut samples, l.parallel, 4096, |start, out| {
            // Random-grouping permutations by rank count (deterministic per
            // instance seed, so a cache per chunk gives the same values).
            let mut perms: HashMap<usize, Vec<u32>> = HashMap::new();
            let mut max_heads = 1usize;
            for (k, s) in out.iter_mut().enumerate() {
                let Collected(r, index) = refs[start + k];
                if let SampleRef::Channel(_) = r {
                    let seed = channel_seed(l.targets[index as usize].channel_type_id);
                    s.0[sample::CHANNEL_SEED_LO] = (seed & 0xffff) as f32;
                    s.0[sample::CHANNEL_SEED_HI] = (seed >> 16) as f32;
                }
                let (group, head, head_count) = place.fill(s, r, index, l, &mut perms);
                max_heads = max_heads.max(head_count);
                s.0[sample::GROUP_INDEX] = group_rank.get(group).copied().unwrap_or(0).max(0) as f32;
                s.0[sample::GROUP_COUNT] = group_count as f32;
                s.0[sample::HEAD_INDEX] = head as f32;
                s.0[sample::HEAD_COUNT] = head_count as f32;
                s.0[sample::SEED] = sample_seed(l.fixture_hashes.get(group).copied().unwrap_or(0), head, inst.key) as f32;
            }
            chunk_heads_lock.lock().unwrap().push(max_heads);
        });
        let max_heads = chunk_heads.into_iter().max().unwrap_or(1);

        let disjoint = disjoint_slots(&refs, inst.signature, l);
        let targeting = Targeting {
            layout_rev,
            key: inst.key,
            signature: inst.signature,
            fixture_mask: inst.fixture_mask.clone(),
            channel_types: inst.channel_types.clone(),
            distribution: inst.distribution.clone(),
            view: inst.view,
        };
        let src = refs.iter().map(|r| r.1).collect();
        let refs: Vec<SampleRef> = refs.into_iter().map(|r| r.0).collect();
        let rgb = rgb_slots(&refs, inst.signature, l.heads);
        SampleCache { targeting, refs, src, samples, max_heads, room, disjoint, rgb }
    }

    /// Layout delta without a changed cluster split: rewrites the position
    /// fields of the moved samples (`targets` / `heads`: moved index ranges)
    /// and, when the room of the instance's face changed, `u`/`v` of every
    /// sample: the same values `build` gives at the new positions. `false`
    /// when the cache cannot be updated (its face is not projected: the
    /// caller drops it and the next frame rebuilds it).
    pub fn update_moved(&mut self, l: &LayoutRefs, targets: &[Range<usize>], heads: &[Range<usize>]) -> bool {
        let view = self.targeting.view;
        let face = l.views.face(view);
        if view != ViewFace::Top && face.is_none() {
            return false;
        }
        let room = face.map(|f| f.room).unwrap_or(l.room);
        if room != self.room {
            // Room coordinates of every sample (x / y are unchanged here).
            par::for_slices(&mut self.samples, l.parallel, 8192, |_, out| {
                for s in out {
                    let (u, v) = room.uv(s.0[sample::X], s.0[sample::Y]);
                    s.0[sample::U] = u;
                    s.0[sample::V] = v;
                }
            });
            self.room = room;
        }
        let place = Placement { view, distribution: &self.targeting.distribution, face, room };
        let ranges = match self.targeting.signature {
            Signature::Scalar => targets,
            Signature::Rgb | Signature::PanTilt => heads,
        };
        let mut perms: HashMap<usize, Vec<u32>> = HashMap::new();
        for r in ranges {
            let lo = self.src.partition_point(|&i| (i as usize) < r.start);
            let hi = self.src.partition_point(|&i| (i as usize) < r.end);
            for n in lo..hi {
                place.fill(&mut self.samples[n], self.refs[n], self.src[n], l, &mut perms);
            }
        }
        true
    }

    /// Writes the per-frame fields: BASE from the working values `buf`
    /// and PHASE = speed phase `sp` − spatial (legacy phase, ABI v1).
    pub fn fill(&mut self, inst: &ModifierInstance, heads: &[Head], buf: &[f32], sp: f32, parallel: bool) {
        let signature = inst.signature;
        let (refs, rgb) = (&self.refs, &self.rgb);
        par::for_slices(&mut self.samples, parallel, 8192, |start, out| {
            frame_fields_range(out, start, refs, rgb, signature, heads, buf, sp);
        });
    }

    /// The samples of this frame as a fill source (`ModifierRuntime::
    /// render_fill`): each requested sample is the cached one with the
    /// per-frame fields written as `fill` writes them, so a runtime gets
    /// the same bytes without the cache being rewritten first.
    pub fn frame<'a>(&'a self, inst: &ModifierInstance, heads: &'a [Head], buf: &'a [f32], sp: f32) -> FrameSamples<'a> {
        FrameSamples { cache: self, signature: inst.signature, heads, buf, sp }
    }

    /// Blends the runtime outputs `out` (arity per sample) into `buf`
    /// (`base` = values before the modifiers, after the effects).
    pub fn blend(&self, inst: &ModifierInstance, heads: &[Head], buf: &mut [f32], base: &[f32], out: &[f32], parallel: bool) {
        // One loop per (output, mode): `engine::blend` with constant
        // arguments, so the per-sample branch on them is compiled away
        // (same function, same operations).
        macro_rules! specialized {
            ($($o:ident, $m:ident);* $(;)?) => {
                match (inst.output, inst.blend) {
                    $((OutputMode::$o, BlendMode::$m) => self.blend_with(inst, heads, buf, base, out, parallel, |prev, b, o, s| blend(BlendMode::$m, OutputMode::$o, prev, b, o, s)),)*
                }
            };
        }
        specialized!(
            Bipolar, Add; Bipolar, Override; Bipolar, Multiply; Bipolar, Max; Bipolar, Min;
            Scale, Add; Scale, Override; Scale, Multiply; Scale, Max; Scale, Min;
            Absolute, Add; Absolute, Override; Absolute, Multiply; Absolute, Max; Absolute, Min;
        )
    }

    /// `blend` with the blend function `f(prev, base, out, strength)`.
    #[allow(clippy::too_many_arguments)]
    fn blend_with<F>(&self, inst: &ModifierInstance, heads: &[Head], buf: &mut [f32], base: &[f32], out: &[f32], parallel: bool, f: F)
    where
        F: Fn(f32, f32, f32, f32) -> f32 + Sync,
    {
        let arity = inst.signature.arity();
        let (signature, strength) = (inst.signature, inst.strength);
        if parallel && self.disjoint && !self.rgb.is_empty() {
            // rgb heads from the compact slots (all in bounds: `disjoint`).
            let scatter = Scatter::new(buf);
            let rgb = &self.rgb;
            par::for_chunks(rgb.len(), true, 8192, |range| {
                let mut slots = Disjoint(&scatter);
                for n in range {
                    blend_rgb(&mut slots, base, &rgb[n], &out[n * 3..n * 3 + 3], strength, &f);
                }
            });
        } else if !self.rgb.is_empty() {
            // rgb heads from the compact slots, in sample order.
            for (n, c) in self.rgb.iter().enumerate() {
                blend_rgb(buf, base, c, &out[n * 3..n * 3 + 3], strength, &f);
            }
        } else if parallel && self.disjoint {
            let scatter = Scatter::new(buf);
            par::for_chunks(self.refs.len(), true, 8192, |range| {
                let mut slots = Disjoint(&scatter);
                for n in range {
                    blend_sample(&mut slots, base, heads, self.refs[n], &out[n * arity..n * arity + arity], signature, strength, &f);
                }
            });
        } else {
            for n in 0..self.refs.len() {
                blend_sample(buf, base, heads, self.refs[n], &out[n * arity..n * arity + arity], signature, strength, &f);
            }
        }
    }
}

/// Writes the per-frame fields of sample `s`: BASE from the working values
/// `buf` (what the sample refers to: a channel or a head's rgb / pan-tilt)
/// and PHASE = speed phase `sp` − spatial (legacy phase, ABI v1).
#[inline]
fn frame_fields(s: &mut Sample, r: SampleRef, signature: Signature, heads: &[Head], buf: &[f32], sp: f32) {
    match r {
        SampleRef::Channel(d) => s.0[sample::BASE0] = buf[d as usize] / 255.0,
        SampleRef::Head(h) => {
            let head = &heads[h as usize];
            if let (Signature::Rgb, Some(c)) = (signature, head.color.as_ref()) {
                let rgb = read_rgb(buf, c);
                s.0[sample::BASE0..sample::BASE0 + 3].copy_from_slice(&rgb);
            } else if let (Some((pc, pf)), Some((tc, tf))) = (head.pan, head.tilt) {
                s.0[sample::BASE0] = read_pair(buf, pc, pf);
                s.0[sample::BASE0 + 1] = read_pair(buf, tc, tf);
            }
        }
    }
    s.0[sample::PHASE] = sp - s.0[sample::SPATIAL];
}

/// `frame_fields` for the samples `out` = `start..start + out.len()` of a
/// cache (`refs`, and its `rgb` slots when present: the same values without
/// reading the heads).
#[inline]
#[allow(clippy::too_many_arguments)]
fn frame_fields_range(out: &mut [Sample], start: usize, refs: &[SampleRef], rgb: &[RgbSlots], signature: Signature, heads: &[Head], buf: &[f32], sp: f32) {
    let end = start + out.len();
    if !rgb.is_empty() {
        for (s, slots) in out.iter_mut().zip(&rgb[start..end]) {
            let v = slots.read(buf);
            s.0[sample::BASE0..sample::BASE0 + 3].copy_from_slice(&v);
            s.0[sample::PHASE] = sp - s.0[sample::SPATIAL];
        }
        return;
    }
    for (s, &r) in out.iter_mut().zip(&refs[start..end]) {
        frame_fields(s, r, signature, heads, buf, sp);
    }
}

/// One frame's samples of a `SampleCache` (`SampleCache::frame`).
pub(crate) struct FrameSamples<'a> {
    cache: &'a SampleCache,
    signature: Signature,
    heads: &'a [Head],
    /// Working values before the instance (BASE source).
    buf: &'a [f32],
    /// Speed phase of the frame.
    sp: f32,
}

impl SampleFill for FrameSamples<'_> {
    fn count(&self) -> usize {
        self.cache.samples.len()
    }

    /// Cached sample + per-frame fields. A cached sample's fields that
    /// `frame_fields` writes for it are overwritten here; the others are
    /// the same in the cache whether `fill` ran on it or not (it writes the
    /// same fields of a sample every frame), so the bytes equal `fill`'s.
    fn write(&self, start: usize, dst: &mut [Sample]) {
        // One block copy of the cached samples (plugin memory is the
        // destination, the chunk stays in cache), then the per-frame fields.
        dst.copy_from_slice(&self.cache.samples[start..start + dst.len()]);
        frame_fields_range(dst, start, &self.cache.refs, &self.cache.rgb, self.signature, self.heads, self.buf, self.sp);
    }
}

/// Blends one sample's output `o` into `buf` with the blend function `f`.
#[inline]
#[allow(clippy::too_many_arguments)]
fn blend_sample<B, F>(buf: &mut B, base: &[f32], heads: &[Head], r: SampleRef, o: &[f32], signature: Signature, strength: f32, f: &F)
where
    B: Slots + ?Sized,
    F: Fn(f32, f32, f32, f32) -> f32,
{
    match r {
        SampleRef::Channel(d) => {
            let d = d as usize;
            let prev = buf.at(d) / 255.0;
            let b = base[d] / 255.0;
            buf.put(d, f(prev, b, o[0], strength) * 255.0);
        }
        SampleRef::Head(h) => {
            let head = &heads[h as usize];
            if let (Signature::Rgb, Some(c)) = (signature, head.color.as_ref()) {
                let prev = read_rgb(buf, c);
                let b = read_rgb(base, c);
                let mut rgb = [0.0f32; 3];
                for k in 0..3 {
                    rgb[k] = f(prev[k], b[k], o[k], strength);
                }
                let vals = rgb_write(c.system, rgb);
                for k in 0..c.system.channel_count() {
                    if c.dmx[k] < buf.len() {
                        buf.put(c.dmx[k], vals[k] * 255.0);
                    }
                }
            } else if let (Some((pc, pf)), Some((tc, tf))) = (head.pan, head.tilt) {
                let pan = f(read_pair(buf, pc, pf), read_pair(base, pc, pf), o[0], strength);
                let tilt = f(read_pair(buf, tc, tf), read_pair(base, tc, tf), o[1], strength);
                write_pair(buf, pc, pf, pan);
                write_pair(buf, tc, tf, tilt);
            }
        }
    }
}

/// `blend_sample` of an rgb head given by its compact slots (same reads,
/// operations and writes; the slots are in bounds).
#[inline(always)]
fn blend_rgb<B, F>(buf: &mut B, base: &[f32], c: &RgbSlots, o: &[f32], strength: f32, f: &F)
where
    B: Slots + ?Sized,
    F: Fn(f32, f32, f32, f32) -> f32,
{
    let prev = c.read(buf);
    let b = c.read(base);
    let mut rgb = [0.0f32; 3];
    for k in 0..3 {
        rgb[k] = f(prev[k], b[k], o[k], strength);
    }
    let vals = rgb_write(c.system, rgb);
    for k in 0..c.system.channel_count() {
        let d = c.dmx[k] as usize;
        if d < buf.len() {
            buf.put(d, vals[k] * 255.0);
        }
    }
}

/// Compact color slots of an rgb instance's samples (every sample is a
/// head with a color system); empty for other signatures or when a head's
/// slots do not fit in u32.
fn rgb_slots(refs: &[SampleRef], signature: Signature, heads: &[Head]) -> Vec<RgbSlots> {
    if signature != Signature::Rgb {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(refs.len());
    for r in refs {
        let SampleRef::Head(h) = *r else { return Vec::new() };
        match heads[h as usize].color.as_ref().and_then(RgbSlots::of) {
            Some(c) => out.push(c),
            None => return Vec::new(),
        }
    }
    out
}

// ── Placement ────────────────────────────────────

/// What the position fields of a sample are computed from: the instance's
/// view face (cached projection, else projected on the fly; `top` = world
/// x/y), its distribution and the face's room.
struct Placement<'a> {
    view: ViewFace,
    distribution: &'a Distribution,
    face: Option<&'a FaceCache>,
    room: Room,
}

impl Placement<'_> {
    /// Writes x, y, z, u, v, spatial, rank and distGroup of sample `s`
    /// (`r` from source `index`: its target or head); returns its (group,
    /// head, head count).
    #[inline]
    fn fill(&self, s: &mut Sample, r: SampleRef, index: u32, l: &LayoutRefs, perms: &mut HashMap<usize, Vec<u32>>) -> (usize, usize, usize) {
        let project = |cached: Option<(f32, f32)>, x: f32, y: f32, z: f32| match cached {
            Some(p) => p,
            None if self.view == ViewFace::Top => (x, y),
            None => self.view.project(x, y, z),
        };
        let (group, head, head_count, x, y, z) = match r {
            SampleRef::Channel(_) => {
                let i = index as usize;
                let t = &l.targets[i];
                let (x, y) = project(self.face.and_then(|f| f.targets.get(i).copied()), t.world_x, t.world_y, t.world_z);
                (t.group_index, t.head_index, l.target_head.get(i).copied().unwrap_or(1), x, y, t.world_z)
            }
            SampleRef::Head(h) => {
                let head = &l.heads[h as usize];
                let (x, y) = project(self.face.and_then(|f| f.heads.get(h as usize).copied()), head.x, head.y, head.z);
                (head.group, head.head, head.head_count, x, y, head.z)
            }
        };
        let d = self.distribution.sample(x, y, group, head, head_count, perms);
        s.0[sample::X] = x;
        s.0[sample::Y] = y;
        // v1.3: height (true z in every face) and room coordinates of the face.
        let (u, v) = self.room.uv(x, y);
        s.0[sample::Z] = z;
        s.0[sample::U] = u;
        s.0[sample::V] = v;
        s.0[sample::SPATIAL] = d.spatial;
        s.0[sample::RANK] = d.rank as f32;
        s.0[sample::DIST_GROUP] = d.group as f32;
        (group, head, head_count)
    }
}

// ── Collection ───────────────────────────────────

/// A collected sample with the target it came from (scalar) or its head.
#[derive(Debug, Clone, Copy)]
struct Collected(SampleRef, u32);

/// Collects the samples of `inst` in render order: scalar = every coarse
/// target of its fixtures and channel types, rgb / panTilt = every head
/// with a color system / pan and tilt on its fixtures.
fn collect(inst: &ModifierInstance, l: &LayoutRefs) -> Vec<Collected> {
    let mut refs = Vec::new();
    match inst.signature {
        Signature::Scalar => {
            for (i, t) in l.targets.iter().enumerate() {
                if t.resolution == 0 || t.dmx_index >= l.buf_len || !inst.targets_group(t.group_index) {
                    continue;
                }
                if !inst.channel_types.is_empty() && !inst.channel_types.contains(&t.channel_type_id) {
                    continue;
                }
                refs.push(Collected(SampleRef::Channel(l.layout.dmx[i]), i as u32));
            }
        }
        Signature::Rgb | Signature::PanTilt => {
            for (h, head) in l.heads.iter().enumerate() {
                let ok = match inst.signature {
                    Signature::Rgb => head.color.is_some(),
                    _ => head.pan.is_some() && head.tilt.is_some(),
                };
                if ok && inst.targets_group(head.group) {
                    refs.push(Collected(SampleRef::Head(h as u32), h as u32));
                }
            }
        }
    }
    refs
}

/// True when the slots the samples read and write are pairwise distinct
/// between samples and all inside the buffer (parallel blend is safe).
fn disjoint_slots(refs: &[Collected], signature: Signature, l: &LayoutRefs) -> bool {
    let mut seen = vec![false; l.buf_len];
    let mut mark = |slot: usize| -> bool {
        match seen.get_mut(slot) {
            Some(s) if !*s => {
                *s = true;
                true
            }
            _ => false,
        }
    };
    for r in refs {
        let ok = match r.0 {
            SampleRef::Channel(d) => mark(d as usize),
            SampleRef::Head(h) => {
                let head = &l.heads[h as usize];
                match (signature, head.color.as_ref()) {
                    (Signature::Rgb, Some(c)) => (0..c.system.channel_count()).all(|k| mark(c.dmx[k])),
                    _ => match (head.pan, head.tilt) {
                        (Some((pc, pf)), Some((tc, tf))) => {
                            mark(pc) && pf.is_none_or(&mut mark) && mark(tc) && tf.is_none_or(&mut mark)
                        }
                        _ => true,
                    },
                }
            }
        };
        if !ok {
            return false;
        }
    }
    true
}
