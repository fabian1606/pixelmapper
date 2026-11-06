// ── View face engine tests ───────────────────────
//
// View faces plan, Phase 5: effects and modifier instances compute on the
// projection of the heads onto their face. The rig is the "tower" case:
// six upright bars (a bar along its local x with rollZ 90 stands up) at
// different x, five heads each from the floor (z 0) to z 0.4. A front-face
// gradient from top to bottom must run along every bar, in sync across the
// bars; the same instance in `top` sees every bar as one point.

use super::*;

// ── Rig ──────────────────────────────────────────

/// Bars (fixtures) and heads per bar.
const BARS: usize = 6;
const HEADS: usize = 5;

/// x of bar `b`.
fn bar_x(b: usize) -> f32 {
    0.1 + 0.15 * b as f32
}

/// Height of head `k` (floor = 0, top = 0.4).
fn head_z(k: usize) -> f32 {
    0.1 * k as f32
}

/// Layout packet with one DIMMER per head at `pos(bar, head)` = (x, y, z);
/// dmx index = bar × HEADS + head.
fn rig(pos: impl Fn(usize, usize) -> (f32, f32, f32)) -> Vec<u8> {
    let mut w = W::default();
    w.f32(12.0).u16(BARS as u16);
    for b in 0..BARS {
        w.u16(b as u16).u32(2000 + b as u32).u16(HEADS as u16);
        for k in 0..HEADS {
            let (x, y, z) = pos(b, k);
            w.u16((b * HEADS + k) as u16).u8(DIMMER).f32(x).f32(y).f32(z).u8(1).u16(0xFFFF).u16(0xFFFF).u8(0).u8(255).u16(k as u16);
        }
    }
    w.0
}

/// Upright bars: every head at (bar x, 0.5, head z).
fn upright() -> Vec<u8> {
    rig(|b, k| (bar_x(b), 0.5, head_z(k)))
}

/// The upright rig as the front face sees it, laid flat on the top view
/// (x, y = −z): a top-face effect there must match the front-face effect.
fn flat_front() -> Vec<u8> {
    rig(|b, k| (bar_x(b), -head_z(k), 0.0))
}

/// Every channel at 200.
fn all_200() -> Vec<u8> {
    let values: Vec<(u16, f32)> = (0..BARS * HEADS).map(|i| (i as u16, 200.0)).collect();
    channels(&values)
}

// ── Packets ──────────────────────────────────────

/// Modifiers packet v3 with one scalar instance: linear distribution from
/// `origin` to `end` in the canvas coordinates of face `view`.
fn modifier_v3(view: u8, origin: (f32, f32), end: (f32, f32)) -> Vec<u8> {
    let mut w = W::default();
    w.u8(3).u16(1);
    w.u32(7).u8(view).u16(0).u8(0).u8(2).u8(0).f32(1.0); // key, view, plugin 0, scalar, scale, add
    w.u8(1).f32(0.0).f32(2.0).f32(0.0); // speed: beat 2
    w.u8(0).u8(1).f32(origin.0).f32(origin.1).f32(end.0).f32(end.1).u8(0); // across, linear
    w.u8(0).u8(1).u32(1).u8(0); // no grouping
    w.u16(0); // no ranks
    w.u8(0).u16(0).u16(1).f32(0.5); // all types, all fixtures, one param
    w.0
}

/// Effects packet v4 with one effect on all fixtures: a travel segment
/// from `origin` to `target` (face `view`), triangle envelope, 4 beats.
fn travel_effect(view: u8, origin: (f32, f32), target: (f32, f32)) -> Vec<u8> {
    let mut w = W::default();
    w.u8(4).u16(1);
    w.u32(0xbeef).u8(view).u8(0).u16(0); // key, view, all types, all fixtures
    for _ in 0..2 {
        w.u8(1).f32(500.0).f32(4.0).f32(0.0).u8(0).f32(0.0); // beat 4, loop, no cycle
    }
    w.u16(1);
    w.f32(0.0).f32(1.0).u8(0).u8(0); // start, end, travel, band
    w.f32(origin.0).f32(origin.1).f32(target.0).f32(target.1).f32(0.0).f32(0.0);
    w.f32(1.0).f32(0.0).f32(1.0).f32(0.0).u16(1).u8(0).f32(1.0); // attack 1, release 1
    w.u8(0).u8(1).u16(0).u16(0); // order, fold, no ranks
    w.u16(0); // no textures
    w.0
}

/// Front face: top of the bars (z 0.4) at v = −0.4, floor at v = 0.
const FRONT: u8 = 2;
const TOP_OF_BARS: (f32, f32) = (0.5, -0.4);
const FLOOR: (f32, f32) = (0.5, 0.0);

/// Working values per (bar, head) after a frame at `beat`.
fn values(e: &mut EffectEngine, beat: f32) -> Vec<Vec<f32>> {
    e.render(beat * 500.0, 16.0);
    (0..BARS).map(|b| e.render_buffer[b * HEADS..(b + 1) * HEADS].to_vec()).collect()
}

// ── Modifiers ────────────────────────────────────

#[test]
fn front_modifier_runs_top_to_bottom_along_upright_bars_in_sync() {
    let (mut e, state) = engine(vec![1.0]);
    e.dispatch_bin(0x14, &upright());
    e.dispatch_bin(0x15, &all_200());
    assert_eq!(e.dispatch_bin(0x16, &modifier_v3(FRONT, TOP_OF_BARS, FLOOR)), 1);
    assert_eq!(e.instances[0].view, ViewFace::Front);
    e.render(0.0, 16.0);
    assert!(e.views.is_cached(ViewFace::Front));

    let st = state.borrow();
    assert_eq!(st.last_samples.len(), BARS * HEADS);
    for (i, s) in st.last_samples.iter().enumerate() {
        let (b, k) = (i / HEADS, i % HEADS);
        let s = &s.0;
        // Top head (k 4) starts the gradient, the floor head ends it, on every bar.
        let expected = 1.0 - k as f32 / 4.0;
        assert!((s[sample::SPATIAL] - expected).abs() < 1e-5, "bar {b} head {k}: spatial {}", s[sample::SPATIAL]);
        // X/Y are the front canvas (u = x, v = −z), Z stays the true height.
        assert!((s[sample::X] - bar_x(b)).abs() < 1e-6);
        assert!((s[sample::Y] + head_z(k)).abs() < 1e-6);
        assert!((s[sample::Z] - head_z(k)).abs() < 1e-6);
        // U/V span the front face's room (x 0.1–0.85, v −0.4–0).
        assert!((s[sample::U] - (bar_x(b) - 0.1) / 0.75).abs() < 1e-5);
        assert!((s[sample::V] - expected).abs() < 1e-5);
    }
    assert!((st.last_ctx.0[ctx::WORLD_DEPTH] - 0.4).abs() < 1e-6);
    assert!((st.last_ctx.0[ctx::WORLD_ASPECT] - 0.75 / 0.4).abs() < 1e-4);
}

#[test]
fn top_modifier_sees_each_upright_bar_as_one_point() {
    let (mut e, state) = engine(vec![1.0]);
    e.dispatch_bin(0x14, &upright());
    e.dispatch_bin(0x15, &all_200());
    // View 0 (top): left → right across the bars.
    e.dispatch_bin(0x16, &modifier_v3(0, (0.1, 0.5), (0.85, 0.5)));
    e.render(0.0, 16.0);
    assert!(!e.views.is_cached(ViewFace::Top), "top reads the world coordinates");
    let st = state.borrow();
    for bar in st.last_samples.chunks(HEADS) {
        assert!(bar.iter().all(|s| s.0[sample::SPATIAL] == bar[0].0[sample::SPATIAL]), "one value per bar");
        assert!(bar.iter().all(|s| s.0[sample::Y] == 0.5));
    }
}

#[test]
fn view_cache_follows_layout_changes() {
    let (mut e, state) = engine(vec![1.0]);
    e.dispatch_bin(0x14, &upright());
    e.dispatch_bin(0x16, &modifier_v3(FRONT, TOP_OF_BARS, FLOOR));
    e.render(0.0, 16.0);
    // Lift the whole rig by 0.2: the front face sees it 0.2 higher.
    e.dispatch_bin(0x14, &rig(|b, k| (bar_x(b), 0.5, head_z(k) + 0.2)));
    assert!(!e.views.is_cached(ViewFace::Front), "layout sync drops the projections");
    e.render(0.0, 16.0);
    let st = state.borrow();
    assert!((st.last_samples[0].0[sample::Y] + 0.2).abs() < 1e-6);
}

#[test]
fn v2_modifier_packets_compute_in_top() {
    let (mut e, _) = engine(vec![1.0]);
    e.dispatch_bin(0x14, &upright());
    assert_eq!(e.dispatch_bin(0x16, &modifiers_v2(&[], 0, false)), 1);
    assert_eq!(e.instances[0].view, ViewFace::Top);
}

// ── Effects ──────────────────────────────────────

#[test]
fn front_effect_runs_along_upright_bars_in_sync() {
    let (mut e, _) = engine(vec![]);
    e.dispatch_bin(0x14, &upright());
    e.dispatch_bin(0x15, &all_200());
    assert_eq!(e.dispatch_bin(0x17, &travel_effect(FRONT, TOP_OF_BARS, FLOOR)), 1);
    assert_eq!(e.effects[0].view, ViewFace::Front);

    // Reference: the same rig laid flat as the front face sees it, top face.
    let (mut flat, _) = engine(vec![]);
    flat.dispatch_bin(0x14, &flat_front());
    flat.dispatch_bin(0x15, &all_200());
    flat.dispatch_bin(0x17, &travel_effect(0, TOP_OF_BARS, FLOOR));

    for beat in [0.5, 1.0, 1.7, 3.2] {
        let v = values(&mut e, beat);
        // In sync: every bar shows the same values head by head.
        for bar in &v {
            assert_eq!(bar, &v[0], "beat {beat}");
        }
        // Identical to the flat reference.
        assert_eq!(v, values(&mut flat, beat), "beat {beat}");
    }
    // The gradient runs along the bar: its heads differ.
    let v = values(&mut e, 1.0);
    assert!(v[0].iter().any(|&x| (x - v[0][0]).abs() > 1.0), "gradient along the bar: {:?}", v[0]);
}

#[test]
fn top_effect_lights_each_upright_bar_evenly() {
    let (mut e, _) = engine(vec![]);
    e.dispatch_bin(0x14, &upright());
    e.dispatch_bin(0x15, &all_200());
    // Top face, left → right across the bars.
    e.dispatch_bin(0x17, &travel_effect(0, (0.1, 0.5), (0.85, 0.5)));
    for bar in values(&mut e, 1.0) {
        assert!(bar.iter().all(|&x| x == bar[0]), "one value per bar: {bar:?}");
    }
}
