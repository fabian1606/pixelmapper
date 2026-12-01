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
// Per frame: `fill` writes BASE and PHASE (parallel chunks, reads only),
// the runtime renders all samples in one call, `blend` writes the outputs
// back (parallel when the slots of different samples are pairwise distinct,
// `disjoint`, else serially in sample order). Every value is computed with
// the same operations as before, so the output is bit-identical.

use std::collections::HashMap;

use crate::distribution::Distribution;
use crate::engine::{blend, channel_seed, sample_seed, Head, HeadColor, ModifierInstance};
use crate::engine::layout::LayoutIndex;
use crate::engine::par::{self, Scatter};
use crate::room::Room;
use crate::runtime::{sample, Sample};
use crate::signatures::{from_dmx16, rgb_read, rgb_write, to_dmx16, Signature};
use crate::types::{BlendMode, OutputMode, RenderTarget};
use crate::view::{ViewCache, ViewFace};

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
    pub samples: Vec<Sample>,
    pub max_heads: usize,
    pub room: Room,
    /// Slots of different samples are pairwise distinct and in bounds.
    disjoint: bool,
}

impl SampleCache {
    /// True when the cache still fits `inst` on layout `layout_rev`.
    pub fn valid_for(&self, inst: &ModifierInstance, layout_rev: u64) -> bool {
        self.targeting.matches(inst, layout_rev)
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
        let project = |cached: Option<(f32, f32)>, x: f32, y: f32, z: f32| match cached {
            Some(p) => p,
            None if inst.view == ViewFace::Top => (x, y),
            None => inst.view.project(x, y, z),
        };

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
                let (group, head, head_count, x, y, z) = match r {
                    SampleRef::Channel(_) => {
                        let i = index as usize;
                        let t = &l.targets[i];
                        let seed = channel_seed(t.channel_type_id);
                        s.0[sample::CHANNEL_SEED_LO] = (seed & 0xffff) as f32;
                        s.0[sample::CHANNEL_SEED_HI] = (seed >> 16) as f32;
                        let (x, y) = project(face.and_then(|f| f.targets.get(i).copied()), t.world_x, t.world_y, t.world_z);
                        (t.group_index, t.head_index, l.target_head.get(i).copied().unwrap_or(1), x, y, t.world_z)
                    }
                    SampleRef::Head(h) => {
                        let head = &l.heads[h as usize];
                        let (x, y) = project(face.and_then(|f| f.heads.get(h as usize).copied()), head.x, head.y, head.z);
                        (head.group, head.head, head.head_count, x, y, head.z)
                    }
                };
                let d = inst.distribution.sample(x, y, group, head, head_count, &mut perms);
                max_heads = max_heads.max(head_count);
                s.0[sample::X] = x;
                s.0[sample::Y] = y;
                // v1.3: height (true z in every face) and room coordinates of the face.
                let (u, v) = room.uv(x, y);
                s.0[sample::Z] = z;
                s.0[sample::U] = u;
                s.0[sample::V] = v;
                s.0[sample::SPATIAL] = d.spatial;
                s.0[sample::RANK] = d.rank as f32;
                s.0[sample::DIST_GROUP] = d.group as f32;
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
        SampleCache { targeting, refs: refs.into_iter().map(|r| r.0).collect(), samples, max_heads, room, disjoint }
    }

    /// Writes the per-frame fields: BASE from the working values `buf`
    /// and PHASE = speed phase `sp` − spatial (legacy phase, ABI v1).
    pub fn fill(&mut self, inst: &ModifierInstance, heads: &[Head], buf: &[f32], sp: f32, parallel: bool) {
        let refs = &self.refs;
        let signature = inst.signature;
        par::for_slices(&mut self.samples, parallel, 8192, |start, out| {
            for (k, s) in out.iter_mut().enumerate() {
                match refs[start + k] {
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
        });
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
        if parallel && self.disjoint {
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
