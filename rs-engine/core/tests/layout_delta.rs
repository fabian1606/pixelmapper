// ── Layout delta (0x1C) and intensity map / factors (0x18 / 0x1D) ──
//
// Correctness bar of the edit deltas (ABI 12):
//   - `sync_layout(A)` + a layout delta to positions B renders every later
//     frame exactly like an engine that got `sync_layout(B)` (same chasers,
//     effects, intensity), with and without a changed cluster split, and
//     with the effect / sample caches warm before the delta;
//   - rejected deltas (unknown fixture, wrong channel count, truncated,
//     trailing bytes) change nothing;
//   - intensity map + factors render like the explicit factor list.
// The opt-in benchmark measures a delta against a full `sync_layout` at
// 1,000,000 channels: `cargo test --release --test layout_delta -- --ignored --nocapture`.

#![cfg(not(target_arch = "wasm32"))]

#[path = "golden/rig.rs"]
mod rig;
#[path = "support/scale.rs"]
mod scale;

use std::time::Instant;

use rig::*;
use rs_engine_core::engine::{EffectEngine, LayoutChannelEntry, LayoutEntry};
use rs_engine_core::motion::MotionKind;
use rs_engine_core::runtime::NullRuntime;
use rs_engine_core::texture::{Anchor, TextureKind};
use rs_engine_core::types::Playback;
use rs_engine_core::view::ViewFace;

// ── Packet writers ───────────────────────────────

/// Layout delta payload for `groups` of `layout` (their current positions).
fn delta(layout: &[LayoutEntry], groups: &[usize]) -> Vec<u8> {
    let mut b = Vec::new();
    b.extend((groups.len() as u32).to_le_bytes());
    for &g in groups {
        let f = layout.iter().find(|f| f.group_index == g).expect("group");
        b.extend((g as u32).to_le_bytes());
        b.extend((f.channels.len() as u32).to_le_bytes());
        for c in &f.channels {
            for v in [c.world_x, c.world_y, c.world_z] {
                b.extend(v.to_le_bytes());
            }
        }
    }
    b
}

/// Copies of a layout (`LayoutEntry` is not `Clone`).
fn copy(layout: &[LayoutEntry]) -> Vec<LayoutEntry> {
    let channel = |c: &LayoutChannelEntry| LayoutChannelEntry {
        dmx_index: c.dmx_index,
        channel_type_id: c.channel_type_id,
        world_x: c.world_x,
        world_y: c.world_y,
        world_z: c.world_z,
        resolution: c.resolution,
        fine_offsets: c.fine_offsets,
        range_min: c.range_min,
        range_max: c.range_max,
        head_index: c.head_index,
    };
    layout.iter().map(|f| LayoutEntry { group_index: f.group_index, id_hash: f.id_hash, channels: f.channels.iter().map(channel).collect() }).collect()
}

/// Moves every channel of fixture `g` by (dx, dy, dz).
fn shift(layout: &mut [LayoutEntry], g: usize, d: (f32, f32, f32)) {
    for c in &mut layout[g].channels {
        c.world_x += d.0;
        c.world_y += d.1;
        c.world_z += d.2;
    }
}

// ── Scenario ─────────────────────────────────────

/// Programs chasers (playing, own values), two effects (travel + noise in
/// top, expand + sparkle in front) and intensity onto `e`.
fn program(e: &mut EffectEngine) {
    let dmx: Vec<usize> = e.targets.iter().map(|t| t.dmx_index).collect();
    e.sync_channels(per_channel(&dmx, |d| playing(&[own(d, 1), own(d, 2), own(d, 3)], beats(1.0), beats(0.25))));
    let mut travel = segment(MotionKind::Travel, (0.1, 0.2), (0.9, 0.8), 0.0);
    travel.width = 0.2;
    let travel = redistribute(travel);
    let noise = texture(TextureKind::Noise, Anchor::Progress, 0xabc);
    let mut expand = segment(MotionKind::Expand, (0.5, -0.3), (0.5, -0.3), 0.6);
    expand.view = ViewFace::Front;
    let mut sparkle = texture(TextureKind::Sparkle, Anchor::Space, 0xdef);
    sparkle.view = ViewFace::Front;
    // Travel + noise on the strips, expand + sparkle (front) on the heads,
    // a noise texture alone (mask 1: every position lit) on everything else.
    let mut moving = effect(1, timing(beats(4.0), Playback::Loop, 0.0), timing(beats(2.0), Playback::Loop, 0.0), vec![travel], vec![noise]);
    moving.fixture_mask = mask(MIXED_FIXTURES, &[0, 1, 6]);
    let mut front = effect(2, timing(beats(3.0), Playback::PingPong, 0.0), timing(beats(1.0), Playback::Loop, 0.0), vec![redistribute(expand)], vec![sparkle]);
    front.fixture_mask = mask(MIXED_FIXTURES, &[3, 4, 5]);
    let mut grain = texture(TextureKind::Noise, Anchor::Progress, 0x123);
    grain.params[0] = 4.0;
    grain.params[2] = 1.0;
    let mut still = effect(3, timing(beats(4.0), Playback::Loop, 0.0), timing(beats(2.0), Playback::Loop, 0.0), vec![], vec![grain]);
    still.fixture_mask = mask(MIXED_FIXTURES, &[2, 7]);
    e.sync_effects(vec![moving, front, still]);
    e.set_intensity(dmx.iter().filter(|d| *d % 4 == 0).map(|&d| (d, 0.7)).collect());
}

/// Frames of `e` at a few times (dmx buffers).
fn frames(e: &mut EffectEngine, times: &[f32]) -> Vec<Vec<u8>> {
    times
        .iter()
        .map(|&t| {
            e.render(t, 16.0);
            e.dmx_buffer.clone()
        })
        .collect()
}

const TIMES: [f32; 6] = [0.0, 130.0, 777.0, 1500.0, 2345.0, 4100.0];
const LATER: [f32; 4] = [5000.0, 6123.0, 7777.0, 9001.0];

/// Asserts that A + delta(groups → B) renders like B from the start.
fn assert_delta_matches(a: Vec<LayoutEntry>, b: Vec<LayoutEntry>, groups: &[usize]) {
    let packet = delta(&b, groups);
    let mut moved = engine_on(a, Box::new(NullRuntime), 120.0);
    program(&mut moved);
    // Warm caches (effect plans, views) on the old positions.
    frames(&mut moved, &TIMES);
    assert_eq!(moved.dispatch_bin(0x1C, &packet), groups.len() as i32);

    let mut direct = engine_on(b, Box::new(NullRuntime), 120.0);
    program(&mut direct);
    assert_eq!(moved.room, direct.room, "room");
    for (h, d) in moved.heads.iter().zip(&direct.heads) {
        assert_eq!((h.group, h.head, h.x.to_bits(), h.y.to_bits(), h.z.to_bits()), (d.group, d.head, d.x.to_bits(), d.y.to_bits(), d.z.to_bits()));
    }
    let (m, d) = (frames(&mut moved, &LATER), frames(&mut direct, &LATER));
    for (i, (fm, fd)) in m.iter().zip(&d).enumerate() {
        assert!(fm.iter().any(|&v| v != 0), "frame {i} renders light");
        if let Some(k) = (0..fm.len()).find(|&k| fm[k] != fd[k]) {
            panic!("frame {i} differs at DMX {k}: delta {} vs direct {}", fm[k], fd[k]);
        }
    }
}

#[test]
fn moved_fixtures_render_like_a_full_layout() {
    let a = mixed_rig();
    let mut b = copy(&a);
    shift(&mut b, 0, (0.05, 0.1, 0.2));
    shift(&mut b, 4, (-0.1, 0.0, 0.1));
    shift(&mut b, 6, (0.0, -0.3, -0.5));
    assert_delta_matches(a, b, &[0, 4, 6]);
}

#[test]
fn a_changed_cluster_split_renders_like_a_full_layout() {
    // A: every head's channels at one position (one cluster per head);
    // B: the par's channels spread out (one cluster per channel), and back.
    let a = mixed_rig();
    let mut b = copy(&a);
    for (k, c) in b[2].channels.iter_mut().enumerate() {
        c.world_x += 0.15 * k as f32;
    }
    assert_delta_matches(copy(&a), copy(&b), &[2]);
    assert_delta_matches(b, a, &[2]);
}

#[test]
fn rejected_deltas_change_nothing() {
    let a = mixed_rig();
    let mut b = copy(&a);
    shift(&mut b, 1, (0.1, 0.1, 0.0));
    let good = delta(&b, &[1, 3]);
    let mut wrong_count = good.clone();
    // Fixture 1's channel count (bytes 8..12) off by one.
    wrong_count[8] = wrong_count[8].wrapping_add(1);
    let mut unknown = good.clone();
    unknown[4..8].copy_from_slice(&99u32.to_le_bytes());
    let mut trailing = good.clone();
    trailing.push(0);
    let truncated = &good[..good.len() - 1];

    let mut e = engine_on(copy(&a), Box::new(NullRuntime), 120.0);
    program(&mut e);
    let mut reference = engine_on(a, Box::new(NullRuntime), 120.0);
    program(&mut reference);
    for bad in [&wrong_count[..], &unknown[..], &trailing[..], truncated] {
        assert_eq!(e.dispatch_bin(0x1C, bad), -1);
    }
    assert_eq!(frames(&mut e, &LATER), frames(&mut reference, &LATER));
}

#[test]
fn duplicate_fixtures_cannot_be_moved() {
    // A group index listed twice has no single target range.
    let mut a = mixed_rig();
    a[1].group_index = 0;
    let mut e = engine_on(copy(&a), Box::new(NullRuntime), 120.0);
    assert_eq!(e.dispatch_bin(0x1C, &delta(&a[..1], &[0])), -1);
}

// ── Intensity map + factors ──────────────────────

/// Intensity map payload: `u32 classes; u32 count; { u32 dmx; u32 class }`.
fn intensity_map(classes: u32, map: &[(u32, u32)]) -> Vec<u8> {
    let mut b = Vec::new();
    b.extend(classes.to_le_bytes());
    b.extend((map.len() as u32).to_le_bytes());
    for &(d, c) in map {
        b.extend(d.to_le_bytes());
        b.extend(c.to_le_bytes());
    }
    b
}

/// Factors payload: `u32 count; f32 × count`.
fn intensity_factors(factors: &[f32]) -> Vec<u8> {
    let mut b = Vec::new();
    b.extend((factors.len() as u32).to_le_bytes());
    for f in factors {
        b.extend(f.to_le_bytes());
    }
    b
}

#[test]
fn intensity_map_and_factors_render_like_the_explicit_list() {
    let layout = mixed_rig();
    let dmx = all_dmx(&layout);
    // Class per slot: dmx % 3 (class 2 also overlaps slot 0 twice).
    let mut map: Vec<(u32, u32)> = dmx.iter().map(|&d| (d as u32, (d % 3) as u32)).collect();
    map.push((dmx[0] as u32, 2));
    let factors = [0.5f32, 1.0, f32::NAN];
    let explicit: Vec<(usize, f32)> =
        map.iter().filter(|e| !(factors[e.1 as usize] >= 1.0)).map(|&(d, c)| (d as usize, factors[c as usize])).collect();

    let mut classes = engine_on(copy(&layout), Box::new(NullRuntime), 120.0);
    program(&mut classes);
    assert_eq!(classes.dispatch_bin(0x18, &intensity_map(3, &map)), map.len() as i32);
    assert_eq!(classes.dispatch_bin(0x1D, &intensity_factors(&factors)), 3);
    let mut list = engine_on(layout, Box::new(NullRuntime), 120.0);
    program(&mut list);
    list.set_intensity(explicit);
    assert_eq!(frames(&mut classes, &LATER), frames(&mut list, &LATER));

    // Corrupt packets are rejected.
    assert_eq!(classes.dispatch_bin(0x18, &intensity_map(2, &map)), -1, "class ≥ class count");
    assert_eq!(classes.dispatch_bin(0x1D, &intensity_factors(&factors)[..9]), -1, "truncated");
    let mut trailing = intensity_factors(&factors);
    trailing.push(0);
    assert_eq!(classes.dispatch_bin(0x1D, &trailing), -1, "trailing bytes");
}

// ── Benchmark (opt-in) ───────────────────────────

/// Cost of a layout delta moving one strip vs a full `sync_layout` at 1M
/// channels (strips of 170 RGB heads), plus the first frame after each
/// (effect plans and caches rebuild there).
#[test]
#[ignore]
fn bench_layout_delta_1m() {
    const CHANNELS: usize = 1_000_000;
    let mut e = scale::build(CHANNELS, scale::Variant::OwnPlaying, false, Box::new(NullRuntime)).engine;
    e.sync_effects(scale::effects_segment_noise());
    e.render(0.0, 16.0);
    let mut moved = scale::layout(CHANNELS, false);
    let strips = moved.len();
    for g in [0, strips / 2] {
        for c in &mut moved[g].channels {
            c.world_x += 0.001;
        }
    }
    let one = delta(&moved, &[strips / 2]);
    let t = Instant::now();
    assert_eq!(e.dispatch_bin(0x1C, &one), 1);
    let delta_one = t.elapsed();
    let t = Instant::now();
    e.render(16.0, 16.0);
    let frame_after_delta = t.elapsed();
    let t = Instant::now();
    e.render(32.0, 16.0);
    let steady = t.elapsed();
    let entries = scale::layout(CHANNELS, false);
    let t = Instant::now();
    e.sync_layout(entries);
    let full = t.elapsed();
    let t = Instant::now();
    e.render(48.0, 16.0);
    let frame_after_full = t.elapsed();
    eprintln!(
        "[layout-delta] 1M ch, {strips} strips: delta (1 strip) {:.2} ms, full sync_layout {:.2} ms; first frame after delta {:.2} ms, after full {:.2} ms, steady {:.2} ms",
        delta_one.as_secs_f64() * 1e3,
        full.as_secs_f64() * 1e3,
        frame_after_delta.as_secs_f64() * 1e3,
        frame_after_full.as_secs_f64() * 1e3,
        steady.as_secs_f64() * 1e3,
    );
}

