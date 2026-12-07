// ── Phase 5 effects tests ────────────────────────
//
// Spot width, pattern ranks folded by `every`, sparkle, strobe and the
// texture anchors `front` / `space`, driven through packets 0x14/0x15/0x17
// (v4) with the builders of `effects_tests.rs`. At 120 BPM beat b = b × 500 ms.

use super::*;
use crate::texture::{sparkle, strobe, TEXTURE_PARAM_COUNT};

// ── Helpers ──────────────────────────────────────

/// Engine with one DIMMER (value 200) per (x, y) position.
fn dimmers_xy(points: &[(f32, f32)]) -> EffectEngine {
    let mut w = W::default();
    w.f32(12.0).u16(points.len() as u16);
    for (g, &(x, y)) in points.iter().enumerate() {
        w.u16(g as u16).u32(1000 + g as u32).u16(1);
        w.u16(g as u16).u8(13).f32(x).f32(y).f32(0.0).u8(1).u16(0xFFFF).u16(0xFFFF).u8(0).u8(255).u16(0);
    }
    let mut e = EffectEngine::new();
    assert_eq!(e.dispatch_bin(0x14, &w.0), points.len() as i32);
    let c = fixed(200.0);
    let entries: Vec<(u16, &Chaser)> = (0..points.len()).map(|i| (i as u16, &c)).collect();
    e.dispatch_bin(0x15, &channels(&entries));
    e
}

/// Renders at `beat` and returns the working values of the first `n` channels.
fn frame(e: &mut EffectEngine, beat: f32, n: usize) -> Vec<f32> {
    e.render(beat * 500.0, 16.0);
    e.render_buffer[..n].to_vec()
}

/// Strobe params: rate, flash, scatter.
fn strobe_params(rate: f32, flash: f32, scatter: f32) -> [f32; TEXTURE_PARAM_COUNT] {
    let mut p = [0.0; TEXTURE_PARAM_COUNT];
    p[0] = rate;
    p[1] = flash;
    p[2] = scatter;
    p
}

/// A texture that blacks out wherever it applies (strobe with flash 0 → n = 0).
fn black(anchor: u8, area: [f32; 4]) -> Tex {
    Tex { start: 0.0, end: 1.0, kind: 2, anchor, area, lut: [1.0; STRENGTH_LUT_SIZE], params: strobe_params(0.25, 0.0, 0.0), view: 0, blend: 1, row: 0, ext: TexExt::default() }
}

// ── Spot ─────────────────────────────────────────

#[test]
fn spot_width_limits_the_band_across_the_arrow() {
    // Arrow left → right through y = 0.5; at beat 2 the band covers x = 0.5.
    let pts = [(0.5, 0.5), (0.5, 0.55), (0.5, 0.575), (0.5, 0.7)];
    let seg = Seg { target: (1.0, 0.5), front: 2, width: 0.2, ..travel() };
    let mut e = dimmers_xy(&pts);
    assert_eq!(e.dispatch_bin(0x17, &effects(&[fx(vec![seg.clone()])])), 1);
    let v = frame(&mut e, 2.0, 4);
    assert_eq!(v[0], 200.0, "on the line");
    assert_eq!(v[1], 200.0, "inside the core (half of the half width)");
    assert!(v[2] > 0.0 && v[2] < 200.0, "soft edge: {}", v[2]);
    assert_eq!(v[3], 0.0, "outside the spot");

    // Without a width (or as a band) the whole band is lit.
    let mut band = dimmers_xy(&pts);
    band.dispatch_bin(0x17, &effects(&[fx(vec![Seg { front: 0, ..seg }])]));
    assert_eq!(frame(&mut band, 2.0, 4), vec![200.0; 4]);
}

#[test]
fn rotate_spot_orbits_on_the_ring() {
    // Hold-only cyclic envelope: the conical front covers every angle, so
    // only the ring falloff decides.
    let pts = [(0.7, 0.5), (0.5, 0.5), (0.5, 0.3), (0.5, 0.95)];
    let seg = Seg { kind: 2, origin: (0.5, 0.5), target: (0.5, 0.5), radius: 0.2, front: 2, width: 0.1, ..travel() };
    let mut e = dimmers_xy(&pts);
    e.dispatch_bin(0x17, &effects(&[fx(vec![seg])]));
    let v = frame(&mut e, 1.0, 4);
    assert_eq!(v[0], 200.0, "on the ring");
    assert_eq!(v[1], 0.0, "center");
    assert_eq!(v[2], 200.0, "on the ring (other side)");
    assert_eq!(v[3], 0.0, "far outside");
}

// ── Pattern ──────────────────────────────────────

#[test]
fn pattern_every_2_alternates_folded_ranks() {
    // Four fixtures folded 1-2-1-2 (ranks 0,1,0,1, count 2); a fifth without
    // a rank stays dark. Envelope: on for half a round, off for the other.
    let pts = [(0.1, 0.5), (0.3, 0.5), (0.5, 0.5), (0.7, 0.5), (0.9, 0.5)];
    let seg = Seg {
        kind: 3,
        env: [0.0, 0.5, 0.0, 0.5],
        rank_count: 2,
        ranks: vec![(0, 0), (1, 1), (2, 0), (3, 1)],
        ..travel()
    };
    let mut e = dimmers_xy(&pts);
    e.dispatch_bin(0x17, &effects(&[fx(vec![seg])]));
    assert_eq!(frame(&mut e, 1.0, 5), vec![200.0, 0.0, 200.0, 0.0, 0.0]);
    assert_eq!(frame(&mut e, 3.0, 5), vec![0.0, 200.0, 0.0, 200.0, 0.0]);
}

#[test]
fn pattern_one_by_one_steps_through_the_ranks() {
    let pts = [(0.1, 0.5), (0.3, 0.5), (0.5, 0.5), (0.7, 0.5)];
    let seg = Seg {
        kind: 3,
        env: [0.0, 0.25, 0.0, 0.75],
        rank_count: 4,
        ranks: vec![(0, 3), (1, 2), (2, 1), (3, 0)],
        ..travel()
    };
    let mut e = dimmers_xy(&pts);
    e.dispatch_bin(0x17, &effects(&[fx(vec![seg])]));
    // Rank r is lit while q ∈ [r/4, r/4 + 1/4) (motion 4 beats → beat r + 0.5).
    for r in 0..4 {
        let v = frame(&mut e, r as f32 + 0.5, 4);
        let lit: Vec<usize> = (0..4).filter(|&i| v[i] > 0.0).collect();
        assert_eq!(lit, vec![3 - r], "beat {}", r as f32 + 0.5);
    }
}

#[test]
fn pattern_head_ranks_win_over_the_fixture_rank() {
    // Fixture 0: four heads (DMX 0–3) ranked 0,1,0,1 per head; fixture 1:
    // one head (DMX 4) ranked 0 as a whole fixture.
    let mut w = W::default();
    w.f32(12.0).u16(2);
    w.u16(0).u32(1000).u16(4);
    for h in 0..4u16 {
        w.u16(h).u8(13).f32(0.1 + h as f32 * 0.1).f32(0.5).f32(0.0).u8(1).u16(0xFFFF).u16(0xFFFF).u8(0).u8(255).u16(h);
    }
    w.u16(1).u32(1001).u16(1);
    w.u16(4).u8(13).f32(0.9).f32(0.5).f32(0.0).u8(1).u16(0xFFFF).u16(0xFFFF).u8(0).u8(255).u16(0);
    let mut e = EffectEngine::new();
    assert_eq!(e.dispatch_bin(0x14, &w.0), 2);
    let c = fixed(200.0);
    let entries: Vec<(u16, &Chaser)> = (0..5).map(|i| (i as u16, &c)).collect();
    e.dispatch_bin(0x15, &channels(&entries));
    let seg = Seg {
        kind: 3,
        env: [0.0, 0.5, 0.0, 0.5],
        rank_count: 2,
        ranks: vec![(1, 0)],
        head_ranks: vec![(0, 0, 0), (0, 1, 1), (0, 2, 0), (0, 3, 1)],
        ..travel()
    };
    assert_eq!(e.dispatch_bin(0x17, &effects(&[fx(vec![seg])])), 1);
    assert_eq!(frame(&mut e, 1.0, 5), vec![200.0, 0.0, 200.0, 0.0, 200.0]);
    assert_eq!(frame(&mut e, 3.0, 5), vec![0.0, 200.0, 0.0, 200.0, 0.0]);
}

// ── Sparkle ──────────────────────────────────────

/// Sparkle params: density, decay.
fn sparkle_params(density: f32, decay: f32) -> [f32; TEXTURE_PARAM_COUNT] {
    let mut p = [0.0; TEXTURE_PARAM_COUNT];
    p[0] = density;
    p[1] = decay;
    p
}

/// Fraction of samples with a visible flash over 64 beats and 16 seeds.
fn lit_fraction(p: &[f32; TEXTURE_PARAM_COUNT]) -> f32 {
    let mut lit = 0;
    let mut n = 0;
    for seed in 0..16u32 {
        for i in 0..2048 {
            let t = i as f32 / 32.0;
            if sparkle(p, seed * 7919 + 1, t) > 0.05 {
                lit += 1;
            }
            n += 1;
        }
    }
    lit as f32 / n as f32
}

#[test]
fn sparkle_is_deterministic_and_bounded() {
    let p = sparkle_params(0.4, 0.3);
    for i in 0..200 {
        let t = i as f32 * 0.037;
        let a = sparkle(&p, 1234, t);
        assert_eq!(a, sparkle(&p, 1234, t));
        assert!((0.0..=1.0).contains(&a));
    }
    // Different heads flash at different times.
    let a: Vec<f32> = (0..64).map(|i| sparkle(&p, 1, i as f32 / 16.0)).collect();
    let b: Vec<f32> = (0..64).map(|i| sparkle(&p, 2, i as f32 / 16.0)).collect();
    assert_ne!(a, b);
}

#[test]
fn sparkle_density_and_decay_scale_the_flashes() {
    assert_eq!(lit_fraction(&sparkle_params(0.0, 0.3)), 0.0);
    let sparse = lit_fraction(&sparkle_params(0.1, 0.1));
    let dense = lit_fraction(&sparkle_params(0.6, 0.1));
    let long = lit_fraction(&sparkle_params(0.1, 0.8));
    assert!(sparse > 0.0, "some flashes");
    assert!(dense > sparse * 2.0, "density: {sparse} → {dense}");
    assert!(long > sparse * 2.0, "decay: {sparse} → {long}");
}

#[test]
fn sparkle_texture_through_the_engine_is_reproducible() {
    let tex = || Tex { start: 0.0, end: 1.0, kind: 1, anchor: 0, area: [0.0; 4], lut: [1.0; STRENGTH_LUT_SIZE], params: sparkle_params(0.5, 0.2), view: 0, blend: 1, row: 0, ext: TexExt::default() };
    let pts = [(0.1, 0.5), (0.9, 0.5)];
    let run = || {
        let mut e = dimmers_xy(&pts);
        e.dispatch_bin(0x17, &effects(&[Fx { texs: vec![tex()], ..fx(vec![]) }]));
        (0..40).flat_map(|i| frame(&mut e, i as f32 * 0.11, 2)).collect::<Vec<f32>>()
    };
    let a = run();
    assert_eq!(a, run());
    assert!(a.iter().any(|&v| v > 0.0) && a.iter().any(|&v| v == 0.0), "flashes on a dark base");
}

// ── Strobe ───────────────────────────────────────

#[test]
fn strobe_flash_is_the_duty_cycle() {
    for flash in [0.1f32, 0.25, 0.5, 0.8] {
        let p = strobe_params(0.25, flash, 0.0);
        let on = (0..4000).filter(|&i| strobe(&p, 9, i as f32 * 0.001 + 0.0001, 0.0, false) > 0.5).count();
        let duty = on as f32 / 4000.0;
        assert!((duty - flash).abs() < 0.01, "flash {flash}: duty {duty}");
    }
    // Period 0.25 beats: on at the start of each period, off after the flash.
    let p = strobe_params(0.25, 0.5, 0.0);
    assert_eq!(strobe(&p, 9, 0.01, 0.0, false), 1.0);
    assert_eq!(strobe(&p, 9, 0.2, 0.0, false), 0.0);
    assert_eq!(strobe(&p, 9, 0.26, 0.0, false), 1.0);
}

#[test]
fn strobe_rate_is_hz_in_time_mode() {
    let p = strobe_params(10.0, 0.5, 0.0);
    assert_eq!(strobe(&p, 9, 0.0, 10.0, true), 1.0);
    assert_eq!(strobe(&p, 9, 0.0, 60.0, true), 0.0);
    assert_eq!(strobe(&p, 9, 0.0, 110.0, true), 1.0);
}

#[test]
fn strobe_scatter_offsets_the_heads() {
    let pattern = |scatter: f32, seed: u32| -> Vec<f32> {
        let p = strobe_params(1.0, 0.5, scatter);
        (0..32).map(|i| strobe(&p, seed, i as f32 / 32.0, 0.0, false)).collect()
    };
    assert_eq!(pattern(0.0, 1), pattern(0.0, 2), "no scatter: in sync");
    let seeds: Vec<Vec<f32>> = (1..6).map(|s| pattern(1.0, s)).collect();
    assert!(seeds.windows(2).any(|w| w[0] != w[1]), "scatter: out of sync");
}

// ── Anchors ──────────────────────────────────────

#[test]
fn space_anchor_limits_the_texture_to_the_area() {
    // Area around x = 0.25 (0.2 × 0.2, soft edge 0.03).
    let pts = [(0.25, 0.5), (0.36, 0.5), (0.8, 0.5)];
    let mut e = dimmers_xy(&pts);
    e.dispatch_bin(0x17, &effects(&[Fx { texs: vec![black(2, [0.25, 0.5, 0.2, 0.2])], ..fx(vec![]) }]));
    let v = frame(&mut e, 1.0, 3);
    assert_eq!(v[0], 0.0, "inside: full texture");
    assert!(v[1] > 0.0 && v[1] < 200.0, "soft edge: {}", v[1]);
    assert_eq!(v[2], 200.0, "outside: untouched");
}

#[test]
fn front_anchor_follows_the_summed_mask() {
    // Attack ramp: at beat 1 the fixture at x = 0 has mask 0.5, so the
    // black texture applies with k = 0.5: 200 × 0.5 × (1 − 0.5) = 50.
    let seg = Seg { env: [1.0, 0.0, 0.0, 0.0], ..travel() };
    let mut e = dimmers_xy(&[(0.0, 0.5)]);
    e.dispatch_bin(0x17, &effects(&[Fx { texs: vec![black(1, [0.0; 4])], ..fx(vec![seg.clone()]) }]));
    assert!(close(frame(&mut e, 1.0, 1)[0], 50.0));

    // Anchored on progress the same texture blacks out the whole front.
    let mut p = dimmers_xy(&[(0.0, 0.5)]);
    p.dispatch_bin(0x17, &effects(&[Fx { texs: vec![black(0, [0.0; 4])], ..fx(vec![seg]) }]));
    assert_eq!(frame(&mut p, 1.0, 1)[0], 0.0);

    // Without motion the mask is 1 everywhere: front = everywhere.
    let mut none = dimmers_xy(&[(0.0, 0.5)]);
    none.dispatch_bin(0x17, &effects(&[Fx { texs: vec![black(1, [0.0; 4])], ..fx(vec![]) }]));
    assert_eq!(frame(&mut none, 1.0, 1)[0], 0.0);
}
