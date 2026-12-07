// ── Motion feature tests (packet 0x17 v7) ────────
//
// Pulse, Pass (fill / clear), the easing curve LUT, rotate arms and twist,
// expand with several origins (together / one after another) and random
// origins, driven through packets 0x14/0x15/0x17 with the builders of
// `effects_tests.rs`. Motion layer = 4 beats, at 120 BPM beat b = b × 500 ms.

use super::*;
use crate::motion_front::{curve_at, fill_level, hash01, RandomOrigins};

// ── Helpers ──────────────────────────────────────

/// Engine with one DIMMER (value 200) per (x, y) position.
fn dimmers_xy(points: &[(f32, f32)]) -> EffectEngine {
    let mut w = W::default();
    // Layout packet 0x14 v4 (u32 counts, indices and fine bytes).
    w.f32(12.0).u32(points.len() as u32);
    for (g, &(x, y)) in points.iter().enumerate() {
        w.u32(g as u32).u32(1000 + g as u32).u32(1);
        w.u32(g as u32).u8(13).f32(x).f32(y).f32(0.0).u8(1).u32(NF).u32(NF).u8(0).u8(255).u32(0);
    }
    let mut e = EffectEngine::new();
    assert_eq!(e.dispatch_bin(0x14, &w.0), points.len() as i32);
    let c = fixed(200.0);
    let entries: Vec<(u16, &Chaser)> = (0..points.len()).map(|i| (i as u16, &c)).collect();
    e.dispatch_bin(0x15, &channels(&entries));
    e
}

/// Engine over `points` running one effect with `segs`.
fn run(points: &[(f32, f32)], segs: Vec<Seg>) -> EffectEngine {
    let mut e = dimmers_xy(points);
    assert_eq!(e.dispatch_bin(0x17, &effects(&[fx(segs)])), 1);
    e
}

/// Working values of the first `n` channels at `beat`.
fn frame(e: &mut EffectEngine, beat: f32, n: usize) -> Vec<f32> {
    e.render(beat * 500.0, 16.0);
    e.render_buffer[..n].to_vec()
}

/// Expand around `origin` with `radius`, hold-only envelope.
fn expand(origin: (f32, f32), radius: f32) -> Seg {
    Seg { kind: 1, origin, target: origin, radius, ..travel() }
}

/// Rotate around (0.5, 0.5) from +x, one beam a quarter turn wide.
fn rotate() -> Seg {
    Seg { kind: 2, origin: (0.5, 0.5), target: (0.6, 0.5), env: [0.0, 0.25, 0.0, 0.75], ..travel() }
}

// ── Pulse ────────────────────────────────────────

#[test]
fn pulse_lights_every_sample_at_once_and_cycles_repeat_times() {
    // Hold half, gap half, twice per segment: on at 0.5 and 2.5 beats, off at 1.5.
    let pulse = Seg { kind: 4, env: [0.0, 1.0, 0.0, 1.0], repeat: 2, ..travel() };
    let mut e = run(&[(0.0, 0.5), (0.9, 0.2)], vec![pulse]);
    assert_eq!(frame(&mut e, 0.5, 2), vec![200.0, 200.0]);
    assert_eq!(frame(&mut e, 1.5, 2), vec![0.0, 0.0]);
    assert_eq!(frame(&mut e, 2.5, 2), vec![200.0, 200.0]);
}

#[test]
fn pulse_ignores_easing_and_curve() {
    // An ease-in curve would delay the pulse; the pulse runs on raw progress.
    let pulse = Seg { kind: 4, env: [0.0, 1.0, 0.0, 1.0], repeat: 1, easing: 1, curve: vec![0.0, 0.0, 0.0, 1.0], ..travel() };
    let mut e = run(&[(0.3, 0.5)], vec![pulse]);
    assert_eq!(frame(&mut e, 1.0, 1), vec![200.0]); // local 0.25: hold
    assert_eq!(frame(&mut e, 3.0, 1), vec![0.0]); // local 0.75: gap
}

#[test]
fn pulse_blends_like_any_other_segment() {
    // Pulse in row 1, an Intersect (multiply) travel band on top in row 0.
    let pulse = Seg { kind: 4, env: [0.0, 1.0, 0.0, 0.0], row: 1, ..travel() };
    let band = Seg { blend: 1, row: 0, env: [0.0, 1.0, 0.0, 0.0], ..travel() };
    let mut e = run(&[(0.05, 0.5), (0.45, 0.5)], vec![pulse, band]);
    // Beat 0.4 (q 0.1): the band reached x 0.05 (s 0.1) but not x 0.45 (s 0.9).
    assert_eq!(frame(&mut e, 0.4, 2), vec![200.0, 0.0]);
}

// ── Pass ─────────────────────────────────────────

#[test]
fn fill_keeps_samples_lit_behind_the_front() {
    // Travel x 0 → 0.5 (s = 2x), hard edge (attack 0).
    let fill = Seg { pass: 1, ..travel() };
    let mut e = run(&[(0.1, 0.5), (0.35, 0.5)], vec![fill.clone()]);
    assert_eq!(frame(&mut e, 0.0, 2), vec![0.0, 0.0], "dark at progress 0");
    assert_eq!(frame(&mut e, 2.0, 2), vec![200.0, 0.0], "front at s 0.5");
    assert_eq!(frame(&mut e, 3.0, 2), vec![200.0, 200.0], "stays lit behind the front");
    assert_eq!(frame(&mut e, 3.99, 2), vec![200.0, 200.0], "all lit at the end");

    // Through with the same envelope: x 0.1 is dark again at beat 3.
    let mut through = run(&[(0.1, 0.5)], vec![Seg { pass: 0, ..fill }]);
    assert_eq!(frame(&mut through, 3.0, 1), vec![0.0]);
}

#[test]
fn clear_is_the_inverse_of_fill() {
    let clear = Seg { pass: 2, ..travel() };
    let mut e = run(&[(0.1, 0.5), (0.4, 0.5)], vec![clear]);
    assert_eq!(frame(&mut e, 0.0, 2), vec![200.0, 200.0], "all lit at progress 0");
    assert_eq!(frame(&mut e, 2.0, 2), vec![0.0, 200.0], "front switched x 0.1 off");
    assert_eq!(frame(&mut e, 3.99, 2), vec![0.0, 0.0], "all dark at the end");
}

#[test]
fn fill_edge_softness_comes_from_the_attack_share() {
    // Attack half of the envelope: a soft edge of width 0.5 behind the front.
    let soft = Seg { pass: 1, env: [1.0, 1.0, 0.0, 0.0], ..travel() };
    let mut e = run(&[(0.15, 0.5)], vec![soft]);
    let v = frame(&mut e, 2.0, 1)[0]; // q 0.5: front f = 0.75, s 0.3 in the edge
    assert!(v > 0.0 && v < 200.0, "soft edge: {v}");
    assert!(close(fill_level(0.5, 0.3, 0.5) * 200.0, v));
    // Hold / release / gap / repeat do not change Fill.
    assert_eq!(fill_level(1.0, 1.0, 0.0), 1.0);
    assert_eq!(fill_level(0.0, 0.0, 0.0), 0.0);
}

#[test]
fn rotate_fill_is_one_turn_from_the_direction() {
    // Angles 0, 90° (clockwise on screen, y down) and 270°.
    let pts = [(0.7, 0.5), (0.5, 0.7), (0.5, 0.3)];
    let fill = Seg { pass: 1, repeat: 3, ..rotate() };
    let mut e = run(&pts, vec![fill]);
    // Beat 2 = half a turn (repeat ignored): 0° and 90° lit, 270° not yet.
    assert_eq!(frame(&mut e, 2.0, 3), vec![200.0, 200.0, 0.0]);
    assert_eq!(frame(&mut e, 3.99, 3), vec![200.0, 200.0, 200.0]);
}

// ── Easing curve ─────────────────────────────────

#[test]
fn curve_lut_is_linear_between_entries() {
    assert_eq!(curve_at(&[], 0.3), 0.3);
    assert!(close(curve_at(&[0.0, 1.0, 0.0], 0.25), 0.5));
    assert!(close(curve_at(&[0.0, 1.0, 0.0], 0.75), 0.5));
    assert_eq!(curve_at(&[0.2, 0.4], 2.0), 0.4);
}

#[test]
fn ping_pong_curve_fills_and_drains_again() {
    // Front out to the end at half time, back to the start at the end.
    let lut: Vec<f32> = (0..65).map(|i| 1.0 - (i as f32 / 32.0 - 1.0).abs()).collect();
    let seg = Seg { pass: 1, curve: lut, ..travel() };
    let mut e = run(&[(0.4, 0.5)], vec![seg]);
    assert_eq!(frame(&mut e, 2.0, 1), vec![200.0], "front at the target");
    assert_eq!(frame(&mut e, 3.8, 1), vec![0.0], "front back near the start");
}

#[test]
fn steps_curve_stays_crisp() {
    // Two levels with a jump of one LUT entry (256 entries): the front holds at 0.5.
    let lut: Vec<f32> = (0..256).map(|i| if i < 128 { 0.0 } else { 0.5 }).collect();
    let seg = Seg { pass: 1, curve: lut, ..travel() };
    let mut e = run(&[(0.1, 0.5), (0.3, 0.5)], vec![seg]);
    assert_eq!(frame(&mut e, 1.5, 2), vec![0.0, 0.0], "first step: front at 0");
    assert_eq!(frame(&mut e, 2.5, 2), vec![200.0, 0.0], "second step: front at s 0.5 (x 0.25)");
    assert_eq!(frame(&mut e, 3.5, 2), vec![200.0, 0.0], "held");
}

// ── Rotate arms and twist ────────────────────────

#[test]
fn arms_add_evenly_spaced_beams() {
    let pts = [(0.7, 0.5), (0.3, 0.5)]; // angles 0 and 180°
    let mut one_arm = run(&pts, vec![rotate()]);
    assert_eq!(frame(&mut one_arm, 0.1, 2), vec![200.0, 0.0]);
    let mut two_arms = run(&pts, vec![Seg { arms: 2, ..rotate() }]);
    assert_eq!(frame(&mut two_arms, 0.1, 2), vec![200.0, 200.0]);
}

#[test]
fn twist_bends_the_beam_with_distance() {
    let pts = [(0.6, 0.5), (0.9, 0.5)]; // same angle, distance 0.1 and 0.4
    let mut straight = run(&pts, vec![rotate()]);
    assert_eq!(frame(&mut straight, 0.8, 2), vec![200.0, 200.0]);
    // Twist 1 turn per world unit: the far sample lags 0.4 of a turn.
    let mut spiral = run(&pts, vec![Seg { twist: 1.0, ..rotate() }]);
    assert_eq!(frame(&mut spiral, 0.8, 2), vec![200.0, 0.0]);
    // Twist does not apply with Fill.
    let mut fill = run(&pts, vec![Seg { twist: 1.0, pass: 1, ..rotate() }]);
    let v = frame(&mut fill, 0.8, 2);
    assert_eq!(v[0], v[1]);
}

// ── Expand origins ───────────────────────────────

#[test]
fn several_origins_fire_together() {
    let pts = [(0.15, 0.5), (0.85, 0.5), (0.5, 0.5)];
    let base = expand((0.1, 0.5), 0.2);
    let mut single = run(&pts, vec![base.clone()]);
    assert_eq!(frame(&mut single, 1.0, 3), vec![200.0, 0.0, 0.0]);
    let mut both = run(&pts, vec![Seg { origins: vec![(0.9, 0.5)], ..base }]);
    // q 0.25: phase 0.5 − s 0.25 near each origin; the middle is out of reach.
    assert_eq!(frame(&mut both, 1.0, 3), vec![200.0, 200.0, 0.0]);
}

#[test]
fn several_origins_fire_one_after_another() {
    let pts = [(0.15, 0.5), (0.85, 0.5)];
    let chain = Seg { origins: vec![(0.9, 0.5)], sequence: 1, ..expand((0.1, 0.5), 0.2) };
    let mut e = run(&pts, vec![chain]);
    // q 0.2: origin 0 runs (slot 0 … 2/3), origin 1 starts at 1/3.
    assert_eq!(frame(&mut e, 0.8, 2), vec![200.0, 0.0]);
    // q 0.6: origin 0 at q0 0.9 (phase 1.55, done), origin 1 at q1 0.4 (phase 0.55).
    assert_eq!(frame(&mut e, 2.4, 2), vec![0.0, 200.0]);
}

#[test]
fn clear_with_several_origins_inverts_the_combined_fill() {
    let pts = [(0.15, 0.5), (0.85, 0.5), (0.5, 0.5)];
    let clear = Seg { pass: 2, origins: vec![(0.9, 0.5)], ..expand((0.1, 0.5), 0.2) };
    let mut e = run(&pts, vec![clear]);
    assert_eq!(frame(&mut e, 0.0, 3), vec![200.0, 200.0, 200.0]);
    assert_eq!(frame(&mut e, 2.0, 3), vec![0.0, 0.0, 200.0]);
}

#[test]
fn random_origins_are_deterministic_and_inside_the_bounds() {
    let r = RandomOrigins { count: 3, seed: 42, bounds: (0.2, 0.1, 0.6, 0.3) };
    for pass in -2..5 {
        for j in 0..3 {
            let (x, y) = r.origin(pass, j);
            assert!((0.2..0.6).contains(&x) && (0.1..0.3).contains(&y), "({x}, {y})");
            assert_eq!(r.origin(pass, j), (x, y));
        }
    }
    assert_ne!(hash01(42, 0, 0), hash01(43, 0, 0));
    assert_ne!(r.origin(0, 0), r.origin(1, 0), "re-drawn per pass");
}

#[test]
fn random_origins_render_the_same_for_the_same_seed() {
    let pts: Vec<(f32, f32)> = (0..16).map(|i| ((i % 4) as f32 / 4.0 + 0.1, (i / 4) as f32 / 4.0 + 0.1)).collect();
    let drops = |seed: u32| Seg { origin_mode: 1, count: 3, seed, bounds: [0.0, 0.0, 1.0, 1.0], radius: 0.4, repeat: 2, ..expand((0.5, 0.5), 0.4) };
    let mut a = run(&pts, vec![drops(7)]);
    let mut b = run(&pts, vec![drops(7)]);
    let mut c = run(&pts, vec![drops(8)]);
    let (mut lit, mut differs) = (false, false);
    for beat in [0.3, 1.1, 1.9, 2.6, 3.4] {
        let va = frame(&mut a, beat, pts.len());
        assert_eq!(va, frame(&mut b, beat, pts.len()));
        lit |= va.iter().any(|&v| v > 0.0);
        differs |= va != frame(&mut c, beat, pts.len());
    }
    assert!(lit, "drops light something");
    assert!(differs, "another seed draws other origins");
}

#[test]
fn random_origins_with_fill() {
    // One drop over the whole bounds with a huge radius: fill reaches every sample, fading out.
    let fill = Seg { pass: 1, origin_mode: 1, count: 1, seed: 1, bounds: [0.4, 0.4, 0.6, 0.6], ..expand((0.5, 0.5), 5.0) };
    let mut e = run(&[(0.5, 0.5)], vec![fill]);
    let early = frame(&mut e, 1.0, 1)[0];
    let late = frame(&mut e, 3.0, 1)[0];
    assert!(early > late && late > 0.0, "fades over its pass: {early} → {late}");
}
