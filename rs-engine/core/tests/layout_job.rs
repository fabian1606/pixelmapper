// ── Layout jobs (two-phase layout sync) ──────────
//
// A layout packet built as a job — on another thread, with the first
// frame's caches prebuilt — and installed renders exactly like the plain
// dispatch: same DMX, same plugin inputs (ctx + every sample field). A job
// that went stale (chaser slots or the layout changed before the install)
// equals `sync_layout` on the engine's current state.

#![cfg(not(target_arch = "wasm32"))]

#[path = "golden/rig.rs"]
mod rig;

use std::sync::{Arc, Mutex};

use rig::*;
use rs_engine_core::bin_protocol::NO_FINE_BYTE;
use rs_engine_core::distribution::{Distribution, Grouping, Mode};
use rs_engine_core::engine::{EffectEngine, LayoutEntry};
use rs_engine_core::motion::MotionKind;
use rs_engine_core::runtime::{FrameCtx, ModifierRuntime, RuntimeError, Sample};
use rs_engine_core::signatures::Signature;
use rs_engine_core::texture::{Anchor, TextureKind};
use rs_engine_core::types::{BlendMode, OutputMode, Playback};
use rs_engine_core::view::ViewFace;

// ── Helpers ──────────────────────────────────────

/// Layout packet 0x14 v4 of `entries`.
fn packet(entries: &[LayoutEntry]) -> Vec<u8> {
    let mut b = Vec::new();
    b.extend(METERS_PER_UNIT.to_le_bytes());
    b.extend((entries.len() as u32).to_le_bytes());
    let wire = |v: usize| if v == NO_FINE_BYTE { u32::MAX } else { v as u32 };
    for f in entries {
        b.extend((f.group_index as u32).to_le_bytes());
        b.extend(f.id_hash.to_le_bytes());
        b.extend((f.channels.len() as u32).to_le_bytes());
        for c in &f.channels {
            b.extend((c.dmx_index as u32).to_le_bytes());
            b.push(c.channel_type_id);
            for v in [c.world_x, c.world_y, c.world_z] {
                b.extend(v.to_le_bytes());
            }
            b.push(c.resolution);
            b.extend(wire(c.fine_offsets[0]).to_le_bytes());
            b.extend(wire(c.fine_offsets[1]).to_le_bytes());
            b.push(c.range_min);
            b.push(c.range_max);
            b.extend(c.head_index.to_le_bytes());
        }
    }
    b
}

/// Records an FNV digest of every plugin call's ctx and samples and outputs
/// a mix of all sample fields (any wrong cached field shows up).
#[derive(Clone, Default)]
struct Recorder(Arc<Mutex<Vec<(u32, u64)>>>);

impl ModifierRuntime for Recorder {
    fn prepare(&mut self, _: u32, _: u32, _: &[f32]) -> Result<(), RuntimeError> {
        Ok(())
    }

    fn render(&mut self, instance: u32, ctx: &FrameCtx, samples: &[Sample], arity: usize, out: &mut [f32]) -> Result<(), RuntimeError> {
        let mut h = 0xcbf2_9ce4_8422_2325u64;
        let mut eat = |v: f32| h = (h ^ v.to_bits() as u64).wrapping_mul(0x0000_0100_0000_01b3);
        ctx.0.iter().for_each(|&v| eat(v));
        for (i, s) in samples.iter().enumerate() {
            s.0.iter().for_each(|&v| eat(v));
            let mix: f32 = s.0.iter().enumerate().map(|(k, v)| v * (0.013 + k as f32 * 0.0071)).sum();
            for c in 0..arity {
                out[i * arity + c] = (mix + c as f32 * 0.31).rem_euclid(1.0);
            }
        }
        self.0.lock().unwrap().push((instance, h));
        Ok(())
    }
}

/// Chasers, three effects (travel + noise top, expand + sparkle front,
/// coherent noise alone) and modifiers on three faces.
fn program(e: &mut EffectEngine) {
    let dmx: Vec<usize> = e.targets.iter().map(|t| t.dmx_index).collect();
    e.sync_channels(per_channel(&dmx, |d| playing(&[own(d, 1), own(d, 2), own(d, 3)], beats(1.0), beats(0.25))));
    let travel = redistribute(segment(MotionKind::Travel, (0.1, 0.2), (0.9, 0.8), 0.0));
    let mut expand = segment(MotionKind::Expand, (0.5, -0.3), (0.5, -0.3), 0.6);
    expand.view = ViewFace::Front;
    let mut sparkle = texture(TextureKind::Sparkle, Anchor::Space, 0xdef);
    sparkle.view = ViewFace::Front;
    let mut grain = texture(TextureKind::Noise, Anchor::Progress, 0x123);
    grain.params[2] = 1.0;
    let mut moving = effect(1, timing(beats(4.0), Playback::Loop, 0.0), timing(beats(2.0), Playback::Loop, 0.0), vec![travel], vec![texture(TextureKind::Noise, Anchor::Progress, 0xabc)]);
    moving.fixture_mask = mask(MIXED_FIXTURES, &[0, 1, 6]);
    let mut front = effect(2, timing(beats(3.0), Playback::PingPong, 0.0), timing(beats(1.0), Playback::Loop, 0.0), vec![redistribute(expand)], vec![sparkle]);
    front.fixture_mask = mask(MIXED_FIXTURES, &[3, 4, 5]);
    let still = effect(3, timing(beats(4.0), Playback::Loop, 0.0), timing(beats(2.0), Playback::Loop, 0.0), vec![], vec![grain]);
    e.sync_effects(vec![moving, front, still]);
    let scalar = instance(1, 0, Signature::Scalar, OutputMode::Scale, BlendMode::Multiply, vec![]);
    let mut rgb = instance(2, 0, Signature::Rgb, OutputMode::Absolute, BlendMode::Max, vec![]);
    rgb.view = ViewFace::Front;
    rgb.distribution = Distribution { mode: Mode::Radial, origin: (0.5, -0.4), end: (0.9, -0.4), grouping: Grouping::Random, grouping_n: 3, grouping_seed: 77, ..Default::default() };
    let mut pan_tilt = instance(3, 0, Signature::PanTilt, OutputMode::Bipolar, BlendMode::Override, vec![]);
    pan_tilt.view = ViewFace::Left;
    e.sync_modifiers(vec![scalar, rgb, pan_tilt]);
}

/// A second layout: the mixed rig moved, one fixture dropped, a strip added.
fn next_layout() -> Vec<LayoutEntry> {
    let mut b: Vec<LayoutEntry> = mixed_rig().into_iter().filter(|f| f.group_index != 3).collect();
    for f in &mut b {
        for c in &mut f.channels {
            c.world_x = c.world_x * 0.9 + 0.05;
            c.world_z += 0.1;
        }
    }
    b.push(strip(8, 0x9009, 300, 6, &[RED, GREEN, BLUE], (0.1, 0.6), (0.6, 0.65), 0.4));
    b
}

/// Frames (DMX) and plugin call digests of `e` at `times`.
fn run(e: &mut EffectEngine, rec: &Recorder, times: &[f32]) -> (Vec<Vec<u8>>, Vec<(u32, u64)>) {
    rec.0.lock().unwrap().clear();
    let frames = times
        .iter()
        .map(|&t| {
            e.render(t, 16.0);
            e.dmx_buffer.clone()
        })
        .collect();
    (frames, rec.0.lock().unwrap().clone())
}

const BEFORE: [f32; 3] = [0.0, 300.0, 777.0];
const AFTER: [f32; 6] = [800.0, 816.0, 832.0, 1500.0, 2345.0, 4100.0];

/// Engine on the mixed rig, programmed, warmed up (caches built).
fn engine(rec: &Recorder) -> EffectEngine {
    let mut e = engine_on(mixed_rig(), Box::new(rec.clone()), 120.0);
    program(&mut e);
    run(&mut e, rec, &BEFORE);
    e
}

/// Asserts equal frames and plugin inputs.
fn assert_same(a: (Vec<Vec<u8>>, Vec<(u32, u64)>), b: (Vec<Vec<u8>>, Vec<(u32, u64)>)) {
    for (i, (fa, fb)) in a.0.iter().zip(&b.0).enumerate() {
        assert!(fa.iter().any(|&v| v != 0), "frame {i} renders light");
        if let Some(k) = (0..fa.len()).find(|&k| fa[k] != fb[k]) {
            panic!("frame {i} differs at DMX {k}: {} vs {}", fa[k], fb[k]);
        }
    }
    assert_eq!(a.1.len(), AFTER.len() * 3, "every instance renders every frame");
    assert_eq!(a.1, b.1, "plugin inputs (ctx + every sample field)");
}

// ── Tests ────────────────────────────────────────

#[test]
fn a_job_built_on_another_thread_renders_like_the_dispatch() {
    let next = packet(&next_layout());
    let rec_a = Recorder::default();
    let mut direct = engine(&rec_a);
    assert_eq!(direct.dispatch_bin(0x14, &next), 8);
    let expected = run(&mut direct, &rec_a, &AFTER);

    for warm in [false, true] {
        let rec_b = Recorder::default();
        let mut staged = engine(&rec_b);
        let job = staged.layout_job(next.clone(), warm);
        assert_eq!(job.warms_caches(), warm);
        let prepared = std::thread::spawn(move || job.build()).join().unwrap().expect("parses");
        // Frames keep rendering the complete old layout until the install.
        let old = run(&mut staged, &rec_b, &[790.0]).0;
        assert!(old[0].iter().any(|&v| v != 0));
        assert_eq!(staged.install_layout(prepared), 8);
        assert_same(run(&mut staged, &rec_b, &AFTER), expected.clone());
    }
}

#[test]
fn a_rejected_packet_builds_nothing() {
    let rec = Recorder::default();
    let e = engine(&rec);
    let mut bad = packet(&next_layout());
    bad.pop();
    assert!(e.layout_job(bad, true).build().is_none());
}

#[test]
fn a_stale_job_equals_sync_layout_on_the_current_state() {
    let next = next_layout();
    // Changed chaser slots between job and install: the reference applies
    // the channels first, then the layout.
    let new_values = |e: &mut EffectEngine| {
        let dmx: Vec<usize> = e.targets.iter().map(|t| t.dmx_index).collect();
        e.sync_channels(per_channel(&dmx, |d| fixed(own(d, 9))));
    };
    let rec_a = Recorder::default();
    let mut reference = engine(&rec_a);
    new_values(&mut reference);
    assert_eq!(reference.dispatch_bin(0x14, &packet(&next)), 8);
    let rec_b = Recorder::default();
    let mut staged = engine(&rec_b);
    let job = staged.layout_job(packet(&next), true);
    new_values(&mut staged);
    let prepared = job.build().unwrap();
    staged.install_layout(prepared);
    assert_same(run(&mut staged, &rec_b, &AFTER), run(&mut reference, &rec_a, &AFTER));

    // A full layout in between: slots from that layout, caches rebuilt.
    let mut other = mixed_rig();
    other.truncate(5);
    let rec_c = Recorder::default();
    let mut reference = engine(&rec_c);
    reference.sync_layout(other.iter().map(copy_entry).collect());
    reference.sync_layout(next.iter().map(copy_entry).collect());
    let rec_d = Recorder::default();
    let mut staged = engine(&rec_d);
    let job = staged.layout_job(packet(&next), true);
    staged.sync_layout(other.iter().map(copy_entry).collect());
    staged.install_layout(job.build().unwrap());
    assert_same(run(&mut staged, &rec_d, &AFTER), run(&mut reference, &rec_c, &AFTER));
}

/// Copy of a layout entry (`LayoutEntry` is not `Clone`).
fn copy_entry(f: &LayoutEntry) -> LayoutEntry {
    let channels = f
        .channels
        .iter()
        .map(|c| rs_engine_core::engine::LayoutChannelEntry {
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
        })
        .collect();
    LayoutEntry { group_index: f.group_index, id_hash: f.id_hash, channels }
}
