// ── Effects tests ────────────────────────────────
//
// Effect-editor plan §3.3 cases (motion mask, envelope, playback, cycle,
// intensity-only masking, texture strength) and the chaser v2 timing
// (packet 0x15 v2), driven through the binary packets like the host does.
// At the default 120 BPM, beat b is rendered at `b × 500` ms.

use crate::engine::{sample_seed, EffectEngine};
use crate::motion::{Easing, Envelope};
use crate::texture::{hash01, lut, Noise, Sample, STRENGTH_LUT_SIZE, TEXTURE_PARAM_COUNT};

// ── Packet builders ──────────────────────────────

/// Little-endian writer.
#[derive(Default)]
struct W(Vec<u8>);
impl W {
    fn u8(&mut self, v: u8) -> &mut Self { self.0.push(v); self }
    fn u16(&mut self, v: u16) -> &mut Self { self.0.extend_from_slice(&v.to_le_bytes()); self }
    fn u32(&mut self, v: u32) -> &mut Self { self.0.extend_from_slice(&v.to_le_bytes()); self }
    fn f32(&mut self, v: f32) -> &mut Self { self.0.extend_from_slice(&v.to_le_bytes()); self }
    /// SpeedConfig: mode, timeMs, beatValue, beatOffset.
    fn speed(&mut self, s: Speed) -> &mut Self { self.u8(s.0).f32(s.1).f32(s.2).f32(s.3) }
}

/// (mode id, timeMs, beatValue, beatOffset).
#[derive(Clone, Copy)]
struct Speed(u8, f32, f32, f32);

/// Beat speed of `beats` with `offset`.
fn beats(beats: f32, offset: f32) -> Speed { Speed(1, 500.0, beats, offset) }

/// u32 "none" sentinel of the layout fine bytes and the rank-entry head (every head).
const NF: u32 = 0xFFFF_FFFF;

/// Fixtures with one channel list each: (dmx, type) at x = `xs[i]`, y = 0.5.
fn layout(fixtures: &[(f32, Vec<(u16, u8)>)]) -> Vec<u8> {
    let mut w = W::default();
    w.f32(12.0).u32(fixtures.len() as u32);
    for (g, (x, chs)) in fixtures.iter().enumerate() {
        w.u32(g as u32).u32(1000 + g as u32).u32(chs.len() as u32);
        for &(dmx, ty) in chs {
            w.u32(dmx.into()).u8(ty).f32(*x).f32(0.5).f32(0.0).u8(1).u32(NF).u32(NF).u8(0).u8(255).u32(0);
        }
    }
    w.0
}

/// Chaser of one entry (all dmx indices share it).
struct Chaser {
    values: Vec<f32>,
    playing: bool,
    step: Speed,
    fade: Speed,
    playback: u8,
    cycle: f32,
    lengths: Vec<f32>,
    /// v4: own steps section as the host sends it (0 = static).
    section: f32,
}

/// A static chaser (one step) of `v`.
fn fixed(v: f32) -> Chaser {
    Chaser { values: vec![v], playing: false, step: beats(1.0, 0.0), fade: beats(0.0, 0.0), playback: 0, cycle: 0.0, lengths: vec![], section: 0.0 }
}

/// Channels packet (v3): every `(dmx, chaser)` its own entry.
fn channels(entries: &[(u16, &Chaser)]) -> Vec<u8> {
    let mut w = W::default();
    w.u32(entries.len() as u32);
    for (dmx, c) in entries {
        w.u32(1).u32((*dmx).into());
        w.u8(c.values.len() as u8).u8(0).u8(c.playing as u8).speed(c.step).speed(c.fade);
        for &v in &c.values { w.f32(v); }
        w.u8(c.playback).f32(c.cycle).u8(c.lengths.len() as u8);
        for &l in &c.lengths { w.f32(l); }
        w.f32(c.section);
    }
    w.0
}

/// One motion segment.
#[derive(Clone)]
struct Seg {
    start: f32,
    end: f32,
    kind: u8,
    origin: (f32, f32),
    target: (f32, f32),
    radius: f32,
    /// attack, hold, release, gap.
    env: [f32; 4],
    repeat: u16,
    easing: u8,
    strength: f32,
    /// Front id (0 band, 2 spot) and spot width.
    front: u8,
    width: f32,
    /// Pattern: rank count, (fixture index, rank) entries for whole
    /// fixtures and (fixture index, head, rank) entries for single heads.
    rank_count: u16,
    ranks: Vec<(u16, u16)>,
    head_ranks: Vec<(u16, u16, u16)>,
    /// View face id the segment computes in (0 = top).
    view: u8,
    /// Blend id (0 add … 5 override) and timeline row (0 = top).
    blend: u8,
    row: u16,
    /// v7: pass id (0 through, 1 fill, 2 clear), rotate arms and twist.
    pass: u8,
    arms: u8,
    twist: f32,
    /// v7: expand origins mode (0 handles, 1 random), sequence (0 together,
    /// 1 chain), random count, seed and bounds (x0, y0, x1, y1).
    origin_mode: u8,
    sequence: u8,
    count: u8,
    seed: u32,
    bounds: [f32; 4],
    /// v7: origins after `origin` and the easing curve LUT (empty = enum).
    origins: Vec<(f32, f32)>,
    curve: Vec<f32>,
}

/// A travel segment 0..1 from x = 0 to x = 0.5 (s = 2x), hold-only envelope.
fn travel() -> Seg {
    Seg { start: 0.0, end: 1.0, kind: 0, origin: (0.0, 0.5), target: (0.5, 0.5), radius: 0.0, env: [0.0, 1.0, 0.0, 0.0], repeat: 1, easing: 0, strength: 1.0, front: 0, width: 0.0, rank_count: 0, ranks: vec![], head_ranks: vec![], view: 0, blend: 0, row: 0, pass: 0, arms: 1, twist: 0.0, origin_mode: 0, sequence: 0, count: 1, seed: 0, bounds: [0.0, 0.0, 1.0, 1.0], origins: vec![], curve: vec![] }
}

/// One texture.
struct Tex {
    start: f32,
    end: f32,
    kind: u8,
    /// Anchor id (0 progress, 1 front, 2 space) and area (cx, cy, w, h).
    anchor: u8,
    area: [f32; 4],
    lut: [f32; STRENGTH_LUT_SIZE],
    params: [f32; TEXTURE_PARAM_COUNT],
    /// View face id the texture computes in (0 = top).
    view: u8,
    /// Blend id (1 multiply = default) and timeline row (0 = top).
    blend: u8,
    row: u16,
    /// v8 tail (units, sparkle mode, wave shape / offset, arrow).
    ext: TexExt,
}

/// v8 texture tail.
#[derive(Clone)]
struct TexExt {
    /// Unit kind id (0 pixel … 4 cells; informational).
    unit: u8,
    /// Sparkle mode id (0 flash, 1 dropout).
    sparkle_mode: u8,
    /// Wave shape id (0 hard, 1 soft, 2 pump) and offset id (0 none,
    /// 1 random, 2 alternate, 3 direction).
    wave_shape: u8,
    wave_offset: u8,
    /// Arrow (from x, y, to x, y).
    arrow: Option<[f32; 4]>,
    /// Units (id, x, y, phase).
    units: Vec<(u32, f32, f32, f32)>,
    /// Entries (fixture index, head (0xFFFF = all), unit index).
    entries: Vec<(u16, u16, u16)>,
}

impl Default for TexExt {
    /// Pixel units, flash, hard wave with the random offset (the strobe
    /// before v8), no arrow, no units.
    fn default() -> Self {
        TexExt { unit: 0, sparkle_mode: 0, wave_shape: 0, wave_offset: 1, arrow: None, units: vec![], entries: vec![] }
    }
}

impl Tex {
    /// Field-wise copy.
    fn clone_tex(&self) -> Tex {
        Tex { start: self.start, end: self.end, kind: self.kind, anchor: self.anchor, area: self.area, lut: self.lut, params: self.params, view: self.view, blend: self.blend, row: self.row, ext: self.ext.clone() }
    }
}

/// One effect.
struct Fx {
    types: Vec<u8>,
    /// Fixture mask bytes (empty = all).
    mask: Vec<u8>,
    motion: (Speed, u8, f32),
    texture: (Speed, u8, f32),
    /// v8: chaser cycles `[beats, ms]` (`None` = flag 0).
    chaser: Option<[f32; 2]>,
    segs: Vec<Seg>,
    texs: Vec<Tex>,
}

/// An effect on all fixtures and intensity types with a 4-beat motion and texture.
fn fx(segs: Vec<Seg>) -> Fx {
    Fx { types: vec![], mask: vec![], motion: (beats(4.0, 0.0), 0, 0.0), texture: (beats(4.0, 0.0), 0, 0.0), chaser: None, segs, texs: vec![] }
}

/// Effects packet (0x17 v9: view, blend and row per segment and texture;
/// u32 counts and ranks; chaser cycles; pass, arms, twist, origins and
/// curve per segment; texture tail with a u32 unit table).
fn effects(list: &[Fx]) -> Vec<u8> {
    let mut w = W::default();
    w.u8(9).u32(list.len() as u32);
    for (i, e) in list.iter().enumerate() {
        w.u32(0xabc0 + i as u32).u8(e.types.len() as u8);
        for &t in &e.types { w.u8(t); }
        w.u32(e.mask.len() as u32);
        for &m in &e.mask { w.u8(m); }
        for (speed, playback, cycle) in [e.motion, e.texture] {
            w.speed(speed).u8(playback).f32(cycle);
        }
        let [cb, ct] = e.chaser.unwrap_or([0.0, 0.0]);
        w.u8(e.chaser.is_some() as u8).f32(cb).f32(ct);
        w.u16(e.segs.len() as u16);
        for s in &e.segs {
            w.f32(s.start).f32(s.end).u8(s.view).u8(s.blend).u16(s.row).u8(s.kind).u8(s.front).f32(s.origin.0).f32(s.origin.1).f32(s.target.0).f32(s.target.1).f32(s.radius).f32(s.width);
            for v in s.env { w.f32(v); }
            w.u16(s.repeat).u8(s.easing).f32(s.strength).u8(0).u8(1).u32(s.rank_count.into()).u32((s.ranks.len() + s.head_ranks.len()) as u32);
            for &(f, r) in &s.ranks { w.u32(f.into()).u32(NF).u32(r.into()); }
            for &(f, h, r) in &s.head_ranks { w.u32(f.into()).u32(h.into()).u32(r.into()); }
            w.u8(s.pass).u8(s.arms).f32(s.twist).u8(s.origin_mode).u8(s.sequence).u8(s.count).u32(s.seed);
            for v in s.bounds { w.f32(v); }
            w.u16(s.origins.len() as u16);
            for &(x, y) in &s.origins { w.f32(x).f32(y); }
            w.u16(s.curve.len() as u16);
            for &v in &s.curve { w.u16((v.clamp(0.0, 1.0) * 65535.0).round() as u16); }
        }
        w.u16(e.texs.len() as u16);
        for t in &e.texs {
            w.f32(t.start).f32(t.end).u8(t.view).u8(t.blend).u16(t.row).u8(t.kind).u8(t.anchor);
            for v in t.area { w.f32(v); }
            for v in t.lut { w.f32(v); }
            for v in t.params { w.f32(v); }
            let x = &t.ext;
            w.u8(x.unit).u8(x.sparkle_mode).u8(x.wave_shape).u8(x.wave_offset).u8(x.arrow.is_some() as u8);
            for v in x.arrow.unwrap_or([0.0; 4]) { w.f32(v); }
            w.u32(x.units.len() as u32);
            for &(id, ux, uy, ph) in &x.units { w.u32(id).f32(ux).f32(uy).f32(ph); }
            w.u32(x.entries.len() as u32);
            // Head 0xFFFF in the fixtures = every head (wire 0xFFFFFFFF).
            for &(f, h, u) in &x.entries { w.u32(f.into()).u32(if h == 0xFFFF { NF } else { h.into() }).u32(u.into()); }
        }
    }
    w.0
}

/// Engine with one DIMMER fixture per x position, every dimmer at 200.
fn dimmers(xs: &[f32]) -> EffectEngine {
    let mut e = EffectEngine::new();
    let fixtures: Vec<(f32, Vec<(u16, u8)>)> = xs.iter().enumerate().map(|(i, &x)| (x, vec![(i as u16, 13)])).collect();
    assert_eq!(e.dispatch_bin(0x14, &layout(&fixtures)), xs.len() as i32);
    let c = fixed(200.0);
    let entries: Vec<(u16, &Chaser)> = (0..xs.len()).map(|i| (i as u16, &c)).collect();
    e.dispatch_bin(0x15, &channels(&entries));
    e
}

/// Renders at `beat` and returns the working value of `dmx`.
fn at(e: &mut EffectEngine, beat: f32, dmx: usize) -> f32 {
    e.render(beat * 500.0, 16.0);
    e.render_buffer[dmx]
}

/// Engine with one dimmer at `x` and the given effect.
fn one(x: f32, effect: Fx) -> EffectEngine {
    let mut e = dimmers(&[x]);
    assert_eq!(e.dispatch_bin(0x17, &effects(&[effect])), 1);
    e
}

fn close(a: f32, b: f32) -> bool { (a - b).abs() < 1e-3 }

/// `hash01(12345, 1)` and `hash01(0, 0)` of the plugin SDK (computed with
/// 32-bit wrapping arithmetic outside the engine).
const HASH01_12345_1: f32 = 0.4391722083091736;
const HASH01_0_0: f32 = 0.6979502439498901;

// ── Motion mask ──────────────────────────────────

#[test]
fn empty_motion_layer_is_mask_one() {
    let mut e = one(0.3, fx(vec![]));
    for beat in [0.0, 1.3, 2.7] {
        assert_eq!(at(&mut e, beat, 0), 200.0);
    }
}

#[test]
fn gap_between_segments_is_dark() {
    // Segment covers the first half of the 4-beat motion only.
    let mut e = one(0.0, fx(vec![Seg { end: 0.5, ..travel() }]));
    assert_eq!(at(&mut e, 0.5, 0), 200.0); // p 0.125 inside, s 0 → phase 0.5
    assert_eq!(at(&mut e, 3.0, 0), 0.0); // p 0.75 in the gap
}

#[test]
fn overlapping_segments_add_and_clamp() {
    let seg = Seg { strength: 0.6, ..travel() };
    let mut single = one(0.0, fx(vec![seg.clone()]));
    let mut double = one(0.0, fx(vec![seg.clone(), seg.clone()]));
    assert!(close(at(&mut single, 1.0, 0), 120.0));
    assert_eq!(at(&mut double, 1.0, 0), 200.0); // 0.6 + 0.6 clamped to 1
    let weak = Seg { strength: 0.3, ..travel() };
    let mut sum = one(0.0, fx(vec![weak.clone(), weak]));
    assert!(close(at(&mut sum, 1.0, 0), 120.0)); // 0.3 + 0.3
}

// ── Element blend (ABI 9) ────────────────────────

/// Pattern segment lighting only fixture 0 (rank 0 of 2), always on.
fn mask_fixture0(row: u16, blend: u8) -> Seg {
    Seg { kind: 3, env: [0.0, 1.0, 0.0, 0.0], rank_count: 1, ranks: vec![(0, 0)], row, blend, ..travel() }
}

#[test]
fn multiply_segment_masks_the_rows_below() {
    // Full-strength band in row 1 (bottom) lights both fixtures at beat 1
    // (s = 2x → x 0 and 0.2 inside the front); the pattern on top masks it.
    let band = Seg { env: [0.0, 1.0, 0.0, 0.0], row: 1, ..travel() };
    let mut e = dimmers(&[0.0, 0.2]);
    assert_eq!(e.dispatch_bin(0x17, &effects(&[fx(vec![mask_fixture0(0, 1), band.clone()])])), 1);
    assert_eq!(at(&mut e, 1.0, 0), 200.0); // inside the mask
    assert_eq!(at(&mut e, 1.0, 1), 0.0); // fixture 1 has no rank: masked out
    // Same elements with Add: both lit.
    let mut add = dimmers(&[0.0, 0.2]);
    add.dispatch_bin(0x17, &effects(&[fx(vec![mask_fixture0(0, 0), band])]));
    assert_eq!(at(&mut add, 1.0, 1), 200.0);
}

#[test]
fn intersect_masks_whatever_its_row() {
    // The mask lies in the lower row and still masks the band above it.
    let band = Seg { env: [0.0, 1.0, 0.0, 0.0], row: 0, ..travel() };
    let mut e = dimmers(&[0.0, 0.2]);
    e.dispatch_bin(0x17, &effects(&[fx(vec![band, mask_fixture0(1, 1)])]));
    assert_eq!(at(&mut e, 1.0, 0), 200.0);
    assert_eq!(at(&mut e, 1.0, 1), 0.0);
}

#[test]
fn lone_intersect_shows_itself_lone_subtract_is_dark() {
    let mut i = dimmers(&[0.0, 0.2]);
    i.dispatch_bin(0x17, &effects(&[fx(vec![mask_fixture0(0, 1)])]));
    assert_eq!(at(&mut i, 1.0, 0), 200.0);
    assert_eq!(at(&mut i, 1.0, 1), 0.0);
    let mut s = dimmers(&[0.0]);
    s.dispatch_bin(0x17, &effects(&[fx(vec![mask_fixture0(0, 2)])]));
    assert_eq!(at(&mut s, 1.0, 0), 0.0);
}

#[test]
fn subtract_cuts_and_override_replaces() {
    let band = Seg { env: [0.0, 1.0, 0.0, 0.0], row: 1, ..travel() };
    let mut cut = dimmers(&[0.0, 0.2]);
    cut.dispatch_bin(0x17, &effects(&[fx(vec![mask_fixture0(0, 2), band.clone()])]));
    assert_eq!(at(&mut cut, 1.0, 0), 0.0); // cut out
    assert_eq!(at(&mut cut, 1.0, 1), 200.0); // untouched
    let weak = Seg { strength: 0.25, ..mask_fixture0(0, 5) };
    let mut over = dimmers(&[0.0, 0.2]);
    over.dispatch_bin(0x17, &effects(&[fx(vec![weak, band])]));
    assert!(close(at(&mut over, 1.0, 0), 50.0)); // replaced by 0.25
    assert_eq!(at(&mut over, 1.0, 1), 0.0); // replaced by 0 (no rank)
}

#[test]
fn envelope_gap_pauses_between_passes() {
    // Hold half of the pass, gap the other half; s = 0: phase = 2q.
    let seg = Seg { env: [0.0, 1.0, 0.0, 1.0], ..travel() };
    let mut e = one(0.0, fx(vec![seg]));
    assert_eq!(at(&mut e, 0.5, 0), 200.0); // q 0.125 → phase 0.25 (hold)
    assert_eq!(at(&mut e, 1.5, 0), 0.0); // q 0.375 → phase 0.75 (gap)
}

#[test]
fn attack_ramps_and_release_falls() {
    let env = Envelope { attack: 1.0, hold: 0.0, release: 1.0, gap: 0.0, repeat: 1 };
    assert!(close(env.level(0.25), 0.5));
    assert!(close(env.level(0.5), 1.0));
    assert!(close(env.level(0.75), 0.5));
    assert_eq!(Envelope { attack: 0.0, hold: 0.0, release: 0.0, gap: 0.0, repeat: 1 }.level(0.3), 1.0);
}

#[test]
fn repeats_add_passes_inside_the_segment() {
    let gap = [0.0, 1.0, 0.0, 1.0];
    // repeat 1: phase = 2q; repeat 2: phase = 3q (s = 0). Beat 1.6 → q 0.4.
    let mut once = one(0.0, fx(vec![Seg { env: gap, ..travel() }]));
    let mut twice = one(0.0, fx(vec![Seg { env: gap, repeat: 2, ..travel() }]));
    assert_eq!(at(&mut once, 1.6, 0), 0.0); // phase 0.8 → gap
    assert_eq!(at(&mut twice, 1.6, 0), 200.0); // phase 1.2 → second pass, hold
    assert_eq!(at(&mut twice, 2.8, 0), 0.0); // phase 2.1 ≥ repeat → done
}

#[test]
fn far_samples_complete_their_pass() {
    // s = 1 at the target: phase = 2q − 1 reaches the whole pass by q = 1.
    let mut e = one(0.5, fx(vec![Seg { env: [1.0, 0.0, 0.0, 0.0], ..travel() }]));
    assert_eq!(at(&mut e, 1.0, 0), 0.0); // q 0.25 → phase < 0 (front not there yet)
    assert!(close(at(&mut e, 3.0, 0), 100.0)); // q 0.75 → phase 0.5 → attack half
}

#[test]
fn easing_shapes_the_segment_progress() {
    assert!(close(Easing::EaseIn.apply(0.5), 0.25));
    assert!(close(Easing::EaseOut.apply(0.5), 0.75));
    assert!(close(Easing::EaseInOut.apply(0.25), 0.125));
    // Ease-in: q = 0.0625 at beat 1 → phase 0.125 with an attack ramp → 0.125.
    let mut e = one(0.0, fx(vec![Seg { env: [1.0, 0.0, 0.0, 0.0], easing: 1, ..travel() }]));
    assert!(close(at(&mut e, 1.0, 0), 25.0));
}

#[test]
fn pingpong_runs_the_motion_backward() {
    // Attack ramp, s = 0: level = 2q on the first half.
    let seg = Seg { env: [1.0, 0.0, 0.0, 0.0], ..travel() };
    let mut looped = one(0.0, fx(vec![seg.clone()]));
    let mut pingpong = one(0.0, Fx { motion: (beats(4.0, 0.0), 1, 0.0), ..fx(vec![seg]) });
    assert!(close(at(&mut looped, 1.0, 0), 100.0));
    assert!(close(at(&mut pingpong, 1.0, 0), 100.0));
    // Beat 7: loop p 0.75 (phase 1.5 → past), pingpong p 0.25 again.
    assert_eq!(at(&mut looped, 7.0, 0), 0.0);
    assert!(close(at(&mut pingpong, 7.0, 0), 100.0));
}

#[test]
fn once_hold_keeps_the_last_state() {
    // Sample beyond the target (s = 1.5): lit at the very end of the segment.
    let mut looped = one(0.75, fx(vec![travel()]));
    let mut held = one(0.75, Fx { motion: (beats(4.0, 0.0), 2, 0.0), ..fx(vec![travel()]) });
    assert_eq!(at(&mut looped, 4.5, 0), 0.0); // p 0.125 → phase < 0
    assert_eq!(at(&mut held, 4.5, 0), 200.0); // p 1 → phase 0.5
    assert_eq!(at(&mut held, 40.5, 0), 200.0);
}

#[test]
fn offset_shifts_the_motion() {
    let seg = Seg { env: [1.0, 0.0, 0.0, 0.0], ..travel() };
    let mut plain = one(0.0, fx(vec![seg.clone()]));
    let mut shifted = one(0.0, Fx { motion: (beats(4.0, 1.0), 0, 0.0), ..fx(vec![seg]) });
    assert!(close(at(&mut shifted, 0.0, 0), at(&mut plain, 1.0, 0)));
    assert!(close(at(&mut shifted, 0.5, 0), at(&mut plain, 1.5, 0)));
}

#[test]
fn cycle_cuts_and_restarts_the_motion() {
    // 3-beat motion in a 4-beat cycle; segment on the first 40 %.
    let seg = Seg { end: 0.4, ..travel() };
    let mut free = one(0.0, Fx { motion: (beats(3.0, 0.0), 0, 0.0), ..fx(vec![seg.clone()]) });
    let mut cut = one(0.0, Fx { motion: (beats(3.0, 0.0), 0, 4.0), ..fx(vec![seg]) });
    // Beat 4.5: free p = 0.5 (outside), cycle c = 0.5 → p 1/6 (inside).
    assert_eq!(at(&mut free, 4.5, 0), 0.0);
    assert_eq!(at(&mut cut, 4.5, 0), 200.0);
    // Beat 3.5 lies in the cut tail of the second pass: p = 0.5/3 both ways.
    assert_eq!(at(&mut cut, 3.5, 0), 200.0);
}

#[test]
fn mask_scales_intensity_channels_only() {
    let mut e = EffectEngine::new();
    // RED, DIMMER, PAN, COLOR_WHEEL on one fixture.
    e.dispatch_bin(0x14, &layout(&[(0.0, vec![(0, 0), (1, 13), (2, 14), (3, 29)])]));
    let c = fixed(200.0);
    e.dispatch_bin(0x15, &channels(&[(0, &c), (1, &c), (2, &c), (3, &c)]));
    // Effect on all four types, dark at beat 3 (gap).
    let effect = Fx { types: vec![0, 13, 14, 29], ..fx(vec![Seg { end: 0.5, ..travel() }]) };
    e.dispatch_bin(0x17, &effects(&[effect]));
    e.render(3.0 * 500.0, 16.0);
    assert_eq!(&e.render_buffer[0..4], &[0.0, 0.0, 200.0, 200.0]);
    assert_eq!(e.dmx_buffer[2], 200);
}

#[test]
fn channel_types_and_fixture_mask_limit_the_effect() {
    let mut e = dimmers(&[0.0, 0.25]);
    // Fixture 1 only (mask bit 1), dark in the gap.
    let effect = Fx { mask: vec![0b10], ..fx(vec![Seg { end: 0.5, ..travel() }]) };
    e.dispatch_bin(0x17, &effects(&[effect]));
    e.render(1500.0, 16.0);
    assert_eq!(&e.render_buffer[0..2], &[200.0, 0.0]);
    // A color-only effect leaves the dimmer alone.
    let effect = Fx { types: vec![0, 1, 2], ..fx(vec![Seg { end: 0.5, ..travel() }]) };
    e.dispatch_bin(0x17, &effects(&[effect]));
    e.render(1500.0, 16.0);
    assert_eq!(&e.render_buffer[0..2], &[200.0, 200.0]);
}

#[test]
fn expand_measures_the_radius() {
    // Origin at x = 0, radius 0.5: the sample at x = 0.25 has s = 0.5.
    let seg = Seg { kind: 1, radius: 0.5, env: [1.0, 0.0, 0.0, 0.0], ..travel() };
    let mut e = one(0.25, fx(vec![seg]));
    // Beat 2: q 0.5 → phase 0.5 → attack half.
    assert!(close(at(&mut e, 2.0, 0), 100.0));
}

// ── Textures ─────────────────────────────────────

/// Noise params: frequency, variation, coherence, sync, hardness, rate.
fn noise_params() -> [f32; TEXTURE_PARAM_COUNT] {
    [0.5, 1.0, 0.0, 0.0, 0.2, 8.0, 0.0, 0.0]
}

/// LUT rising linearly from 0 to 1.
fn ramp() -> [f32; STRENGTH_LUT_SIZE] {
    let mut l = [0.0; STRENGTH_LUT_SIZE];
    for (i, v) in l.iter_mut().enumerate() { *v = i as f32 / (STRENGTH_LUT_SIZE - 1) as f32; }
    l
}

#[test]
fn strength_lut_interpolates() {
    let l = ramp();
    assert!(close(lut(&l, 0.0), 0.0));
    assert!(close(lut(&l, 0.5), 0.5));
    assert!(close(lut(&l, 1.0), 1.0));
    assert!(close(lut(&l, 2.0), 1.0));
}

#[test]
fn texture_strength_curve_scales_the_noise() {
    let tex = Tex { start: 0.0, end: 1.0, kind: 0, anchor: 0, area: [0.0; 4], lut: ramp(), params: noise_params(), view: 0, blend: 1, row: 0, ext: TexExt::default() };
    let mut e = one(0.0, Fx { texs: vec![tex], ..fx(vec![]) });
    // Beat 0: k = 0 → unchanged.
    assert_eq!(at(&mut e, 0.0, 0), 200.0);
    // Beat 3: k = 0.75; expected v × (1 − k (1 − n)) with the engine's noise value.
    let v = at(&mut e, 3.0, 0);
    let t = &e.effects[0].textures[0];
    let s = Sample { seed: sample_seed(1000, 0, t.key), x: 0.0, y: 0.5, phase: 0.0 };
    let n = t.value(&s, 3.0, 1500.0, false);
    assert!(n >= 0.0 && n <= 1.0);
    assert!(close(v, 200.0 * (1.0 - 0.75 * (1.0 - n))), "v {v}, n {n}");
}

#[test]
fn texture_blend_composites_gains_bottom_to_top() {
    // Black strobe (n = 0, gain 0) in row 1 and a constant noise-free
    // texture in row 0: Override with full gain restores the light, Max too,
    // Multiply (default) keeps it dark.
    let black = Tex { start: 0.0, end: 1.0, kind: 2, anchor: 0, area: [0.0; 4], lut: [1.0; STRENGTH_LUT_SIZE], params: [0.25, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], view: 0, blend: 1, row: 1, ext: TexExt::default() };
    // Zero-strength curve on top: gain 1 but strength 0 = transparent.
    let full = |blend: u8| Tex { lut: [0.0; STRENGTH_LUT_SIZE], row: 0, blend, ..black.clone_tex() };
    for (blend, want) in [(1u8, 0.0f32), (3, 0.0), (5, 0.0)] {
        let mut e = one(0.0, Fx { texs: vec![black.clone_tex(), full(blend)], ..fx(vec![]) });
        assert_eq!(at(&mut e, 1.0, 0), want, "blend {blend}");
    }
    // A full-gain texture (strobe always on) overriding the black one.
    let on = |blend: u8| Tex { params: [0.25, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], row: 0, blend, ..black.clone_tex() };
    for (blend, want) in [(1u8, 0.0f32), (3, 200.0), (5, 200.0), (4, 0.0)] {
        let mut e = one(0.0, Fx { texs: vec![black.clone_tex(), on(blend)], ..fx(vec![]) });
        assert_eq!(at(&mut e, 1.0, 0), want, "blend {blend}");
    }
}

#[test]
fn texture_outside_its_window_does_nothing() {
    let tex = Tex { start: 0.5, end: 1.0, kind: 0, anchor: 0, area: [0.0; 4], lut: [1.0; STRENGTH_LUT_SIZE], params: noise_params(), view: 0, blend: 1, row: 0, ext: TexExt::default() };
    let mut e = one(0.0, Fx { texs: vec![tex], ..fx(vec![]) });
    assert_eq!(at(&mut e, 1.0, 0), 200.0);
}

#[test]
fn noise_is_deterministic_and_steps_on_the_beat_with_sync() {
    let mut p = noise_params();
    p[3] = 1.0; // sync: steps on the beat
    p[4] = 1.0; // hard jumps
    let noise = Noise::from_params(&p);
    // Rate 8: one step per 1/8 beat; inside a step the value is constant.
    assert_eq!(noise.value(42, 7, 0.1, 0.2, 1.01), noise.value(42, 7, 0.1, 0.2, 1.11));
    let values: Vec<f32> = (0..32).map(|i| noise.value(42, 7, 0.1, 0.2, i as f32 / 8.0 + 0.01)).collect();
    assert!(values.iter().all(|v| (0.0..=1.0).contains(v)));
    assert!(values.windows(2).any(|w| w[0] != w[1]), "noise never changes");
    // Coherent noise stays in range too.
    p[2] = 1.0;
    let coherent = Noise::from_params(&p);
    assert!((0..32).all(|i| (0.0..=1.0).contains(&coherent.value(9, 3, 0.3, 0.6, i as f32 * 0.37))));
}

#[test]
fn hash_matches_the_plugin_sdk() {
    // Reference values of `hash01` from packages/plugin-sdk (u32 arithmetic).
    assert!(close(hash01(12345, 1), HASH01_12345_1));
    assert!(close(hash01(0, 0), HASH01_0_0));
}

// ── Chaser v2 (0x15) ─────────────────────────────

/// Engine with one DIMMER channel driven by `c`.
fn chaser(c: Chaser) -> EffectEngine {
    let mut e = EffectEngine::new();
    e.dispatch_bin(0x14, &layout(&[(0.0, vec![(0, 13)])]));
    assert_eq!(e.dispatch_bin(0x15, &channels(&[(0, &c)])), 1);
    e
}

/// A playing 4-step chaser (10, 20, 30, 40), 1 beat per step, no fade.
fn steps4() -> Chaser {
    Chaser { values: vec![10.0, 20.0, 30.0, 40.0], playing: true, step: beats(1.0, 0.0), fade: beats(0.0, 0.0), playback: 0, cycle: 0.0, lengths: vec![], section: 4.0 }
}

#[test]
fn chaser_steps_follow_the_beat() {
    let mut e = chaser(steps4());
    assert_eq!(at(&mut e, 0.5, 0), 10.0);
    assert_eq!(at(&mut e, 2.5, 0), 30.0);
    assert_eq!(at(&mut e, 5.5, 0), 20.0);
}

#[test]
fn chaser_step_lengths() {
    let mut e = chaser(Chaser { values: vec![10.0, 20.0, 30.0], lengths: vec![1.0, 2.0, 1.0], ..steps4() });
    assert_eq!(at(&mut e, 0.5, 0), 10.0);
    assert_eq!(at(&mut e, 2.5, 0), 20.0);
    assert_eq!(at(&mut e, 3.5, 0), 30.0);
    assert_eq!(at(&mut e, 4.5, 0), 10.0); // section = 4 beats
    // Missing lengths default to the step duration.
    let mut e = chaser(Chaser { lengths: vec![2.0], ..steps4() });
    assert_eq!(at(&mut e, 1.5, 0), 10.0);
    assert_eq!(at(&mut e, 2.5, 0), 20.0);
}

#[test]
fn chaser_playback_modes() {
    let mut pingpong = chaser(Chaser { playback: 1, ..steps4() });
    assert_eq!(at(&mut pingpong, 4.5, 0), 40.0); // backward pass starts at the last step
    assert_eq!(at(&mut pingpong, 7.5, 0), 10.0);
    let mut held = chaser(Chaser { playback: 2, ..steps4() });
    assert_eq!(at(&mut held, 2.5, 0), 30.0);
    assert_eq!(at(&mut held, 9.0, 0), 40.0);
}

#[test]
fn chaser_cycle_restarts_with_the_effect() {
    let mut e = chaser(Chaser { cycle: 6.0, ..steps4() });
    assert_eq!(at(&mut e, 5.5, 0), 20.0); // second pass, cut at 6
    assert_eq!(at(&mut e, 6.5, 0), 10.0); // restart
}

// ── Effect chaser cycles (0x17 v8, chaser_cycles.rs) ──

/// An effect on the DIMMER channels without elements carrying chaser cycles `[beats, ms]`.
fn cycle_fx(chaser: [f32; 2]) -> Fx {
    Fx { types: vec![13], chaser: Some(chaser), ..fx(vec![]) }
}

#[test]
fn effect_chaser_cycle_restarts_the_steps() {
    // Same result as the chaser's own cycle of 6 (`chaser_cycle_restarts_with_the_effect`).
    let mut e = chaser(steps4());
    assert_eq!(e.dispatch_bin(0x17, &effects(&[cycle_fx([6.0, 0.0])])), 1);
    assert_eq!(at(&mut e, 5.5, 0), 20.0);
    assert_eq!(at(&mut e, 6.5, 0), 10.0);
    // A re-sent config (own cycle 0) keeps the effect's cycle.
    assert_eq!(e.dispatch_bin(0x15, &channels(&[(0, &steps4())])), 1);
    assert_eq!(at(&mut e, 6.5, 0), 10.0);
    // So does a layout resync (carried slots).
    e.dispatch_bin(0x14, &layout(&[(0.0, vec![(0, 13)])]));
    assert_eq!(at(&mut e, 6.5, 0), 10.0);
    // Without the effect the steps run free again.
    assert_eq!(e.dispatch_bin(0x17, &effects(&[])), 0);
    assert_eq!(at(&mut e, 6.5, 0), 30.0);
}

#[test]
fn effect_chaser_cycle_keeps_longer_own_steps_and_units() {
    // Effect cycle 2 < own section 4: the cycle is the own section (a
    // ping-pong chaser then never runs backward).
    let mut e = chaser(Chaser { playback: 1, ..steps4() });
    assert_eq!(at(&mut e, 4.5, 0), 40.0);
    e.dispatch_bin(0x17, &effects(&[cycle_fx([2.0, 0.0])]));
    assert_eq!(at(&mut e, 4.5, 0), 10.0);
    // Time-mode steps take the ms cycle (none here: own section 4000 ms).
    let mut t = chaser(Chaser { step: Speed(0, 1000.0, 1.0, 0.0), playback: 1, section: 4000.0, ..steps4() });
    t.dispatch_bin(0x17, &effects(&[cycle_fx([6.0, 0.0])]));
    t.render(4500.0, 16.0);
    assert_eq!(t.render_buffer[0], 10.0);
    // Two effects: the longest cycle per unit.
    let mut m = chaser(steps4());
    m.dispatch_bin(0x17, &effects(&[cycle_fx([5.0, 0.0]), cycle_fx([6.0, 9000.0])]));
    assert_eq!(at(&mut m, 6.5, 0), 10.0);
}

#[test]
fn effect_chaser_cycle_needs_type_and_fixture() {
    // Other channel type, other fixture, no chaser cycles: the steps run free.
    for effect in [Fx { types: vec![0], ..cycle_fx([6.0, 0.0]) }, Fx { mask: vec![0b10], ..cycle_fx([6.0, 0.0]) }, Fx { chaser: None, ..cycle_fx([6.0, 0.0]) }] {
        let mut e = chaser(steps4());
        e.dispatch_bin(0x17, &effects(&[effect]));
        assert_eq!(at(&mut e, 6.5, 0), 30.0);
    }
}

#[test]
fn chaser_offset_and_time_mode() {
    let mut e = chaser(Chaser { step: beats(1.0, 1.0), ..steps4() });
    assert_eq!(at(&mut e, 0.5, 0), 20.0);
    let mut e = chaser(Chaser { step: Speed(0, 1000.0, 1.0, 0.0), ..steps4() });
    e.render(2500.0, 16.0);
    assert_eq!(e.render_buffer[0], 30.0);
}

#[test]
fn chaser_fade_from_the_previous_step() {
    // Fade half a beat: at beat 1.25 step 1 is halfway in from step 0.
    let mut e = chaser(Chaser { fade: beats(0.5, 0.0), ..steps4() });
    assert!(close(at(&mut e, 1.25, 0), 15.0));
    assert_eq!(at(&mut e, 1.75, 0), 20.0);
    // Fade in ms against beat steps: 250 ms = half a beat at 120 BPM.
    let mut e = chaser(Chaser { fade: Speed(0, 250.0, 0.0, 0.0), ..steps4() });
    assert!(close(at(&mut e, 1.25, 0), 15.0));
}

#[test]
fn legacy_infinite_speed_is_static() {
    let mut e = chaser(Chaser { step: Speed(2, 0.0, 1.0, 0.0), ..steps4() });
    assert_eq!(at(&mut e, 2.5, 0), 10.0); // active edit step 0
}

#[test]
fn bad_effect_packets_are_rejected() {
    let mut e = dimmers(&[0.0]);
    // Former versions (u16 counts and ranks, older element layouts, the
    // two separate v8 lines) and unknown ones.
    for version in [3u8, 4, 5, 6, 7, 8, 10] {
        assert_eq!(e.dispatch_bin(0x17, &[version, 0, 0, 0, 0]), -1, "version {version}");
    }
    let mut good = effects(&[fx(vec![travel()])]);
    good.push(0); // trailing byte
    assert_eq!(e.dispatch_bin(0x17, &good), -1);
    good.pop();
    good.pop(); // truncated
    assert_eq!(e.dispatch_bin(0x17, &good), -1);
    assert_eq!(e.dispatch_bin(0x17, &[9, 0, 0, 0, 0]), 0); // empty list
}

// ── Phase 5 ──────────────────────────────────────

#[path = "effects_phase5_tests.rs"]
mod phase5;

// ── Motion features (v7) ─────────────────────────

#[path = "effects_motion_tests.rs"]
mod motion_v7;

// ── Texture features (v8) ────────────────────────

#[path = "effects_texture_tests.rs"]
mod texture_v8;
