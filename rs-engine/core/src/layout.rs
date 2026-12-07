// ── Layout index ─────────────────────────────────
//
// Static per-target data derived from the layout on `sync_layout`, laid out
// for the render loops (structure of arrays instead of the `RenderTarget`
// structs) plus the facts that decide whether a stage may run in parallel:
//   - `dmx`, `range`, `fine`: what the chaser, effect and output stages read,
//   - `unique_dmx`: no two targets share a DMX slot (scattered writes of
//     different targets never collide, so the order between them is moot),
//   - `coarse_disjoint`: the slots the effects stage writes (coarse + used
//     fine byte of every coarse target) are pairwise distinct,
//   - clusters: maximal runs of consecutive coarse targets on the same
//     (fixture, head) at bit-identical world positions. Everything the
//     effects stage computes before scaling a channel (mask, texture value,
//     seeds) depends only on those, so it is computed once per cluster (the
//     three channels of an RGB pixel share one computation).
//   - heads: coarse channels grouped by (fixture, head) with their color
//     system, in (fixture, head) order (`build_heads`).

use std::ops::Range;

use crate::engine::{Head, HeadColor};
use crate::signatures::ColorSystem;
use crate::types::RenderTarget;

/// Marker of "no index" in the u32 tables.
pub const NONE: u32 = u32::MAX;

/// Fine offset value meaning "no fine byte" (the parser's marker; every
/// other value, 65,535 included, is a real DMX index).
const NO_FINE: usize = crate::bin_protocol::NO_FINE_BYTE;

/// Channel type ids used by head detection.
mod ct {
    pub const RED: u8 = 0;
    pub const GREEN: u8 = 1;
    pub const BLUE: u8 = 2;
    pub const WHITE: u8 = 3;
    pub const AMBER: u8 = 6;
    pub const CYAN: u8 = 8;
    pub const MAGENTA: u8 = 9;
    pub const YELLOW: u8 = 10;
    pub const PAN: u8 = 14;
    pub const TILT: u8 = 15;
}

/// Coarse targets on one head at one position (see the module header).
#[derive(Debug, Clone, Copy)]
pub struct Cluster {
    /// First target of the run (its position / view projection is used).
    pub first: u32,
    pub group: u32,
    pub head: u32,
}

/// Static per-target tables (see the module header).
#[derive(Debug, Clone, Default)]
pub struct LayoutIndex {
    /// DMX slot per target.
    pub dmx: Vec<u32>,
    /// (range_min, range_max) per target.
    pub range: Vec<[u8; 2]>,
    /// Fine slot the effects stage scales with the coarse one (`NONE` when
    /// the target has none inside the buffer, or is not coarse).
    pub fine: Vec<u32>,
    /// Cluster per target (`NONE` for fine-byte targets).
    pub cluster_of: Vec<u32>,
    pub clusters: Vec<Cluster>,
    /// Last target per DMX slot (`NONE` = no target), for `sync_channels`.
    pub dmx_target: Vec<u32>,
    pub unique_dmx: bool,
    pub coarse_disjoint: bool,
}

impl LayoutIndex {
    /// Builds the tables for `targets` and a buffer of `buf_len` slots.
    pub fn build(targets: &[RenderTarget], buf_len: usize) -> Self {
        let n = targets.len();
        let mut dmx = Vec::with_capacity(n);
        let mut range = Vec::with_capacity(n);
        let mut fine = Vec::with_capacity(n);
        let mut cluster_of = Vec::with_capacity(n);
        let mut clusters: Vec<Cluster> = Vec::new();
        let mut dmx_target = vec![NONE; buf_len];
        // Write counts per slot: chaser / output stage (all targets) and the
        // effects stage (coarse + fine slot of coarse targets).
        let mut all_seen = vec![false; buf_len];
        let mut coarse_seen = vec![false; buf_len];
        let (mut unique_dmx, mut coarse_disjoint) = (true, true);
        let mark = |seen: &mut Vec<bool>, slot: usize| -> bool {
            match seen.get_mut(slot) {
                Some(s) if *s => false,
                Some(s) => {
                    *s = true;
                    true
                }
                // Outside the buffer: never written.
                None => true,
            }
        };
        let mut prev: Option<(usize, &RenderTarget)> = None;
        for (i, t) in targets.iter().enumerate() {
            dmx.push(t.dmx_index as u32);
            range.push([t.range_min, t.range_max]);
            if let Some(slot) = dmx_target.get_mut(t.dmx_index) {
                *slot = i as u32;
            }
            unique_dmx &= mark(&mut all_seen, t.dmx_index);
            if t.resolution == 0 {
                fine.push(NONE);
                cluster_of.push(NONE);
                continue;
            }
            let f = t.fine_offsets[0];
            let f = if t.resolution > 1 && f != NO_FINE && f < buf_len { f as u32 } else { NONE };
            fine.push(f);
            coarse_disjoint &= mark(&mut coarse_seen, t.dmx_index);
            if f != NONE {
                coarse_disjoint &= mark(&mut coarse_seen, f as usize);
            }
            // Same head at the same position as the previous coarse target?
            let same = prev.is_some_and(|(_, p)| same_cluster(p, t));
            if !same {
                clusters.push(Cluster { first: i as u32, group: t.group_index as u32, head: t.head_index as u32 });
            }
            cluster_of.push(clusters.len() as u32 - 1);
            prev = Some((i, t));
        }
        Self { dmx, range, fine, cluster_of, clusters, dmx_target, unique_dmx, coarse_disjoint }
    }

    /// Re-derives `cluster_of` / `clusters` after positions changed (layout
    /// delta); the other tables do not depend on positions. Same rule as
    /// `build`.
    pub fn rebuild_clusters(&mut self, targets: &[RenderTarget]) {
        self.cluster_of.clear();
        self.clusters.clear();
        let mut prev: Option<&RenderTarget> = None;
        for (i, t) in targets.iter().enumerate() {
            if t.resolution == 0 {
                self.cluster_of.push(NONE);
                continue;
            }
            if !prev.is_some_and(|p| same_cluster(p, t)) {
                self.clusters.push(Cluster { first: i as u32, group: t.group_index as u32, head: t.head_index as u32 });
            }
            self.cluster_of.push(self.clusters.len() as u32 - 1);
            prev = Some(t);
        }
    }
}

/// True when coarse target `t` joins the cluster of the previous coarse
/// target `p`: same (fixture, head) at a bit-identical position.
fn same_cluster(p: &RenderTarget, t: &RenderTarget) -> bool {
    p.group_index == t.group_index
        && p.head_index == t.head_index
        && p.world_x.to_bits() == t.world_x.to_bits()
        && p.world_y.to_bits() == t.world_y.to_bits()
        && p.world_z.to_bits() == t.world_z.to_bits()
}

// ── Layout delta (0x1C) ──────────────────────────
//
// `sync_layout` records every fixture's target range (targets are pushed
// fixture by fixture, so a fixture's channels are contiguous). A layout
// delta rewrites the positions of whole fixtures in place: the targets'
// world x/y/z, the heads' x/y/z (a head sits at its first coarse target),
// and the cluster split, which is checked inside each moved range only (a
// cluster never spans two fixtures) and re-derived when it changed.

/// Target range of one fixture (by group index) in the last layout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FixtureRange {
    pub start: usize,
    /// Channel count; `AMBIGUOUS` for a group listed more than once.
    pub count: usize,
}

impl FixtureRange {
    /// No fixture with this group index.
    const UNKNOWN: Self = Self { start: usize::MAX, count: 0 };
    /// The group index occurs several times: no single range (deltas reject it).
    const AMBIGUOUS: Self = Self { start: usize::MAX, count: usize::MAX };

    /// Records the range of fixture `group` (several entries → ambiguous).
    pub fn record(ranges: &mut Vec<FixtureRange>, group: usize, start: usize, count: usize) {
        if ranges.len() <= group {
            ranges.resize(group + 1, Self::UNKNOWN);
        }
        let r = &mut ranges[group];
        *r = if *r == Self::UNKNOWN { Self { start, count } } else { Self::AMBIGUOUS };
    }

    /// The start when the range is known and holds `count` channels.
    fn start_for(self, count: usize) -> Option<usize> {
        (self.start != usize::MAX && self.count == count).then_some(self.start)
    }
}

/// A parsed layout delta: `(group, channel count)` per fixture and the new
/// position of every listed channel, flat in record order.
#[derive(Debug, Clone, Default)]
pub struct LayoutDelta {
    pub fixtures: Vec<(usize, usize)>,
    pub xyz: Vec<[f32; 3]>,
}

impl LayoutDelta {
    /// First target of every record, or `None` when a record names an
    /// unknown / ambiguous fixture or another channel count.
    pub fn resolve(&self, ranges: &[FixtureRange]) -> Option<Vec<usize>> {
        self.fixtures.iter().map(|&(group, n)| ranges.get(group)?.start_for(n)).collect()
    }
}

/// What a layout delta moved: target, head and cluster index ranges (one
/// per record, in record order; a fixture without coarse targets has an
/// empty cluster range).
#[derive(Debug, Clone, Default)]
pub struct Moved {
    pub targets: Vec<Range<usize>>,
    pub heads: Vec<Range<usize>>,
    pub clusters: Vec<Range<u32>>,
}

impl Moved {
    /// Number of moved targets.
    pub fn target_count(&self) -> usize {
        self.targets.iter().map(|r| r.len()).sum()
    }
}

/// Writes the delta's positions (records resolved to `starts`) into the
/// targets and their heads. Returns true when the cluster split of `layout`
/// still holds for the new positions (else the caller rebuilds it), and the
/// moved ranges (clusters as in `layout`, valid only when the split held).
pub fn move_targets(targets: &mut [RenderTarget], heads: &mut [Head], layout: &LayoutIndex, starts: &[usize], delta: &LayoutDelta) -> (bool, Moved) {
    let mut clusters_kept = true;
    let mut moved = Moved::default();
    let mut at = 0;
    for (&(group, n), &start) in delta.fixtures.iter().zip(starts) {
        for (t, p) in targets[start..start + n].iter_mut().zip(&delta.xyz[at..at + n]) {
            (t.world_x, t.world_y, t.world_z) = (p[0], p[1], p[2]);
        }
        at += n;
        // Heads of the fixture: a contiguous run of `heads` ((fixture, head) order).
        let lo = heads.partition_point(|h| h.group < group);
        let hi = lo + heads[lo..].partition_point(|h| h.group <= group);
        moved.targets.push(start..start + n);
        moved.heads.push(lo..hi);
        // Clusters are numbered in target order and never span fixtures:
        // the fixture's clusters are one contiguous id range.
        let ids = layout.cluster_of[start..start + n].iter().copied().filter(|&c| c != NONE);
        let (first, last) = ids.fold((NONE, 0), |(f, _), c| (f.min(c), c));
        moved.clusters.push(if first == NONE { 0..0 } else { first..last + 1 });
        let fixture_heads = &mut heads[lo..hi];
        let mut placed = vec![false; fixture_heads.len()];
        let mut prev: Option<usize> = None;
        for i in start..start + n {
            let t = &targets[i];
            if t.resolution == 0 {
                continue;
            }
            // A head takes the position of its first coarse target.
            if let Ok(k) = fixture_heads.binary_search_by_key(&t.head_index, |h| h.head) {
                if !placed[k] {
                    placed[k] = true;
                    let h = &mut fixture_heads[k];
                    (h.x, h.y, h.z) = (t.world_x, t.world_y, t.world_z);
                }
            }
            // The cluster split inside the fixture must be unchanged.
            if let Some(p) = prev {
                let was_same = layout.cluster_of[p] == layout.cluster_of[i];
                clusters_kept &= same_cluster(&targets[p], t) == was_same;
            }
            prev = Some(i);
        }
    }
    (clusters_kept, moved)
}

// ── Heads ────────────────────────────────────────

/// Groups coarse channels into heads and detects color systems. Heads come
/// in (fixture, head) order; within a head the channels keep target order.
pub fn build_heads(targets: &[RenderTarget]) -> Vec<Head> {
    // (fixture, head, target) of every coarse target, sorted stably by
    // (fixture, head) — usually already sorted, then no sort runs.
    let mut keys: Vec<(usize, usize, u32)> =
        targets.iter().enumerate().filter(|(_, t)| t.resolution > 0).map(|(i, t)| (t.group_index, t.head_index, i as u32)).collect();
    if !keys.is_sorted_by_key(|k| (k.0, k.1)) {
        keys.sort_by_key(|k| (k.0, k.1));
    }
    // Head count per fixture: highest head index + 1.
    let groups = keys.iter().map(|k| k.0 + 1).max().unwrap_or(0);
    let mut head_counts = vec![0usize; groups];
    for k in &keys {
        head_counts[k.0] = head_counts[k.0].max(k.1 + 1);
    }
    let fine = |t: &RenderTarget| if t.fine_offsets[0] != NO_FINE && t.resolution > 1 { Some(t.fine_offsets[0]) } else { None };
    let mut heads = Vec::new();
    let mut start = 0;
    while start < keys.len() {
        let (group, head) = (keys[start].0, keys[start].1);
        let mut end = start + 1;
        while end < keys.len() && keys[end].0 == group && keys[end].1 == head {
            end += 1;
        }
        let chs = &keys[start..end];
        let find = |id: u8| chs.iter().map(|k| &targets[k.2 as usize]).find(|t| t.channel_type_id == id);
        let color = match (find(ct::RED), find(ct::GREEN), find(ct::BLUE)) {
            (Some(r), Some(g), Some(b)) => Some(if let Some(w) = find(ct::WHITE) {
                HeadColor { system: ColorSystem::Rgbw, dmx: [r.dmx_index, g.dmx_index, b.dmx_index, w.dmx_index] }
            } else if let Some(a) = find(ct::AMBER) {
                HeadColor { system: ColorSystem::Rgba, dmx: [r.dmx_index, g.dmx_index, b.dmx_index, a.dmx_index] }
            } else {
                HeadColor { system: ColorSystem::Rgb, dmx: [r.dmx_index, g.dmx_index, b.dmx_index, 0] }
            }),
            _ => match (find(ct::CYAN), find(ct::MAGENTA), find(ct::YELLOW)) {
                (Some(c), Some(m), Some(y)) => Some(HeadColor { system: ColorSystem::Cmy, dmx: [c.dmx_index, m.dmx_index, y.dmx_index, 0] }),
                _ => None,
            },
        };
        let first = &targets[chs[0].2 as usize];
        heads.push(Head {
            group,
            head,
            head_count: head_counts[group].max(1),
            x: first.world_x,
            y: first.world_y,
            z: first.world_z,
            color,
            pan: find(ct::PAN).map(|t| (t.dmx_index, fine(t))),
            tilt: find(ct::TILT).map(|t| (t.dmx_index, fine(t))),
        });
        start = end;
    }
    heads
}
