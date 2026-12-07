// ── Texture feature tests (v8) ───────────────────
//
// Effects packet 0x17 v8 / ABI 12: texture units (all / fixture / group /
// cells), the noise arrow (patch size, drift), sparkle dropout, wave shapes
// (hard / soft / pump) and offsets (none / random / alternate / direction),
// unchanged old textures and the parsing of the texture tail. Built with the
// packet builders of `effects_tests.rs`. Every texture here has a full
// strength curve, so a dimmer at 200 reads `200 × n`.

use super::*;
use crate::texture::{gain, sparkle, strobe, Texture};
use crate::texture_wave::{wave, WaveOffset, WaveShape, PUMP_EXPONENT};

// ── Helpers ──────────────────────────────────────

/// All heads of a fixture (head 0xFFFF in an entry).
const ALL: u16 = 0xFFFF;

/// Engine with one fixture per list of head positions; every head is one
/// DIMMER (value 200) and the DMX indices count up over all heads.
fn heads(fixtures: &[Vec<(f32, f32)>]) -> EffectEngine {
    let mut w = W::default();
    // Layout packet 0x14 v4 (u32 counts, indices and fine bytes).
    w.f32(12.0).u32(fixtures.len() as u32);
    let mut dmx = 0u16;
    for (g, hs) in fixtures.iter().enumerate() {
        w.u32(g as u32).u32(1000 + g as u32).u32(hs.len() as u32);
        for (h, &(x, y)) in hs.iter().enumerate() {
            w.u32(dmx.into()).u8(13).f32(x).f32(y).f32(0.0).u8(1).u32(NF).u32(NF).u8(0).u8(255).u32(h as u32);
            dmx += 1;
        }
    }
    let mut e = EffectEngine::new();
    assert_eq!(e.dispatch_bin(0x14, &w.0), fixtures.len() as i32);
    let c = fixed(200.0);
    let entries: Vec<(u16, &Chaser)> = (0..dmx).map(|i| (i, &c)).collect();
    e.dispatch_bin(0x15, &channels(&entries));
    e
}

/// A full-strength texture of `kind` with `params` and the v8 tail `ext`.
fn tex(kind: u8, params: [f32; TEXTURE_PARAM_COUNT], ext: TexExt) -> Tex {
    Tex { start: 0.0, end: 1.0, kind, anchor: 0, area: [0.0; 4], lut: [1.0; STRENGTH_LUT_SIZE], params, view: 0, blend: 1, row: 0, ext }
}

/// Engine of `fixtures` with the single texture `t`.
fn with_tex(fixtures: &[Vec<(f32, f32)>], t: Tex) -> EffectEngine {
    let mut e = heads(fixtures);
    assert_eq!(e.dispatch_bin(0x17, &effects(&[Fx { texs: vec![t], ..fx(vec![]) }])), 1);
    e
}

/// Working values of the first `n` channels at `beat`.
fn vals(e: &mut EffectEngine, beat: f32, n: usize) -> Vec<f32> {
    e.render(beat * 500.0, 16.0);
    e.render_buffer[..n].to_vec()
}

/// Values of the first `n` channels over 48 frames (3.6 beats).
fn series(e: &mut EffectEngine, n: usize) -> Vec<Vec<f32>> {
    (0..48).map(|i| vals(e, 0.03 + i as f32 * 0.075, n)).collect()
}

/// Noise params with patches: frequency, variation, coherence 0.5, sync,
/// hardness, rate.
fn patchy() -> [f32; TEXTURE_PARAM_COUNT] {
    [0.5, 1.0, 0.5, 0.0, 0.2, 8.0, 0.0, 0.0]
}

/// Sparkle params: density 0.5, decay 0.2.
fn sparkly() -> [f32; TEXTURE_PARAM_COUNT] {
    [0.5, 0.2, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
}

/// Wave params: rate (beats), flash, scatter.
fn wave_params(rate: f32, flash: f32, scatter: f32) -> [f32; TEXTURE_PARAM_COUNT] {
    [rate, flash, scatter, 0.0, 0.0, 0.0, 0.0, 0.0]
}

/// Units of the given phases (ids 100 + i, sample point 0.5 / 0.5).
fn units(phases: &[f32]) -> Vec<(u32, f32, f32, f32)> {
    phases.iter().enumerate().map(|(i, &p)| (100 + i as u32, 0.5, 0.5, p)).collect()
}

/// True when channels `a` and `b` are equal in every frame.
fn same(s: &[Vec<f32>], a: usize, b: usize) -> bool {
    s.iter().all(|f| f[a] == f[b])
}

/// True when channels `a` and `b` differ in some frame.
fn differ(s: &[Vec<f32>], a: usize, b: usize) -> bool {
    s.iter().any(|f| f[a] != f[b])
}

/// Two fixtures with two heads each (DMX 0, 1 and 2, 3).
fn two_by_two() -> Vec<Vec<(f32, f32)>> {
    vec![vec![(0.1, 0.2), (0.3, 0.4)], vec![(0.6, 0.7), (0.8, 0.9)]]
}

// ── Units ────────────────────────────────────────

#[test]
fn unit_all_shares_one_value() {
    let ext = TexExt { unit: 3, units: units(&[0.0]), entries: vec![(0, ALL, 0), (1, ALL, 0)], ..TexExt::default() };
    for (kind, params) in [(0u8, patchy()), (1, sparkly())] {
        let s = series(&mut with_tex(&two_by_two(), tex(kind, params, ext.clone())), 4);
        assert!((1..4).all(|i| same(&s, 0, i)), "kind {kind}: every head equal");
        assert!(s.iter().any(|f| f[0] != s[0][0]), "kind {kind}: the value moves");
        // Without units the heads differ.
        let plain = series(&mut with_tex(&two_by_two(), tex(kind, params, TexExt::default())), 4);
        assert!(differ(&plain, 0, 1) && differ(&plain, 0, 2), "kind {kind}: per head without units");
    }
}

#[test]
fn unit_fixture_shares_per_fixture() {
    let ext = TexExt { unit: 1, units: units(&[0.0, 0.0]), entries: vec![(0, ALL, 0), (1, ALL, 1)], ..TexExt::default() };
    for (kind, params) in [(0u8, patchy()), (1, sparkly())] {
        let s = series(&mut with_tex(&two_by_two(), tex(kind, params, ext.clone())), 4);
        assert!(same(&s, 0, 1) && same(&s, 2, 3), "kind {kind}: heads of a fixture equal");
        assert!(differ(&s, 0, 2), "kind {kind}: fixtures differ");
    }
}

#[test]
fn unit_group_maps_two_fixtures_to_one_value() {
    let fixtures = vec![vec![(0.1, 0.5)], vec![(0.5, 0.5)], vec![(0.9, 0.5)]];
    let ext = TexExt { unit: 2, units: units(&[0.0, 0.0]), entries: vec![(0, ALL, 0), (1, ALL, 0), (2, ALL, 1)], ..TexExt::default() };
    for (kind, params) in [(0u8, patchy()), (1, sparkly())] {
        let s = series(&mut with_tex(&fixtures, tex(kind, params, ext.clone())), 3);
        assert!(same(&s, 0, 1), "kind {kind}: grouped fixtures equal");
        assert!(differ(&s, 0, 2), "kind {kind}: other group differs");
    }
}

#[test]
fn unit_cells_head_entries_win_over_the_fixture_entry() {
    // Fixture 0 with four heads: heads 0, 1 → cell 0 by head entry, heads 2,
    // 3 → cell 1 through the whole-fixture entry.
    let fixtures = vec![vec![(0.1, 0.5), (0.2, 0.5), (0.3, 0.5), (0.4, 0.5)]];
    let ext = TexExt { unit: 4, units: units(&[0.0, 0.0]), entries: vec![(0, ALL, 1), (0, 0, 0), (0, 1, 0)], ..TexExt::default() };
    for (kind, params) in [(0u8, patchy()), (1, sparkly())] {
        let s = series(&mut with_tex(&fixtures, tex(kind, params, ext.clone())), 4);
        assert!(same(&s, 0, 1) && same(&s, 2, 3), "kind {kind}: heads of a cell equal");
        assert!(differ(&s, 0, 2), "kind {kind}: cells differ");
    }
}

#[test]
fn head_without_an_entry_keeps_its_own_value() {
    // Only fixture 0 is in a unit; fixture 1 renders as without units.
    let ext = TexExt { unit: 4, units: units(&[0.0]), entries: vec![(0, ALL, 0)], ..TexExt::default() };
    for (kind, params) in [(0u8, patchy()), (1, sparkly()), (2, wave_params(1.0, 0.5, 1.0))] {
        let a = series(&mut with_tex(&two_by_two(), tex(kind, params, ext.clone())), 4);
        let b = series(&mut with_tex(&two_by_two(), tex(kind, params, TexExt::default())), 4);
        for (fa, fb) in a.iter().zip(&b) {
            assert_eq!(fa[2..4], fb[2..4], "kind {kind}");
        }
    }
}

#[test]
fn out_of_range_unit_entries_are_ignored() {
    let ext = TexExt { unit: 4, units: units(&[0.0]), entries: vec![(0, ALL, 5), (1, 0, 1)], ..TexExt::default() };
    let mut e = with_tex(&two_by_two(), tex(1, sparkly(), ext.clone()));
    let t = &e.effects[0].textures[0];
    assert_eq!(t.units.lookup(0, 0), None);
    assert_eq!(t.units.lookup(1, 0), None);
    let a = series(&mut e, 4);
    let b = series(&mut with_tex(&two_by_two(), tex(1, sparkly(), TexExt::default())), 4);
    assert_eq!(a, b);
}

#[test]
fn unit_sample_uses_the_unit_point_and_phase() {
    let ext = TexExt { units: vec![(9, 0.25, 0.75, 0.5)], entries: vec![(0, 1, 0)], ..TexExt::default() };
    let e = with_tex(&two_by_two(), tex(0, patchy(), ext));
    let t = &e.effects[0].textures[0];
    let s = t.sample(0, 1, 0.3, 0.4, || unreachable!("unit head"));
    assert_eq!((s.x, s.y, s.phase), (0.25, 0.75, 0.5));
    assert_eq!(s.seed, crate::texture_units::unit_seed(9, t.key));
    let own = t.sample(0, 0, 0.1, 0.2, || 77);
    assert_eq!(own, Sample { seed: 77, x: 0.1, y: 0.2, phase: 0.0 });
}

// ── Noise arrow ──────────────────────────────────

/// Noise of pure patches (coherence 1) with `drift`.
fn patch_noise(drift: f32) -> Noise {
    Noise::from_params(&[0.5, 1.0, 1.0, 1.0, 1.0, 8.0, drift, 0.0])
}

#[test]
fn noise_arrow_length_is_the_patch_size() {
    let n = patch_noise(0.0);
    let short = Some((0.0, 0.0, 0.1, 0.0));
    let long = Some((0.0, 0.0, 0.4, 0.0));
    let pts = (0..20).map(|i| (i as f32 * 0.047, 0.3 + i as f32 * 0.021));
    let diffs = pts.filter(|&(x, y)| n.value_with_arrow(5, 7, x, y, 1.3, short) != n.value_with_arrow(5, 7, x, y, 1.3, long)).count();
    assert!(diffs > 10, "patch size changes the values ({diffs} of 20)");
}

#[test]
fn noise_drift_moves_the_patches_along_the_arrow() {
    // Arrow along +x of length 0.2, drift 0.5: shift = 0.5 × 0.2 × 2 × beat.
    let arrow = Some((0.0, 0.0, 0.2, 0.0));
    let (drifting, still) = (patch_noise(0.5), patch_noise(0.0));
    for i in 0..16 {
        let beat = 0.3 + i as f32 * 0.41;
        let shift = 0.5 * 0.2 * 2.0 * beat;
        let a = drifting.value_with_arrow(3, 7, 0.37, 0.61, beat, arrow);
        let b = still.value_with_arrow(3, 7, 0.37 - shift, 0.61, beat, arrow);
        assert!(close(a, b), "beat {beat}: {a} vs {b}");
    }
    let moved = (0..16).any(|i| {
        let beat = 0.3 + i as f32 * 0.41;
        drifting.value_with_arrow(3, 7, 0.37, 0.61, beat, arrow) != still.value_with_arrow(3, 7, 0.37, 0.61, beat, arrow)
    });
    assert!(moved, "drift changes the values");
}

#[test]
fn default_length_arrow_without_drift_is_no_arrow() {
    // The host's default arrow: length 1 / lerp(8, 2.5, coherence).
    let coherence = 0.3f32;
    let len = 1.0 / (8.0 + (2.5 - 8.0) * coherence);
    let n = Noise::from_params(&[0.5, 1.0, coherence, 0.0, 0.2, 8.0, 0.0, 0.0]);
    let arrow = Some((0.1, 0.2, 0.1 + len * 0.6, 0.2 + len * 0.8));
    for i in 0..40 {
        let (x, y, beat) = (i as f32 * 0.023, 1.0 - i as f32 * 0.019, i as f32 * 0.17);
        let (a, b) = (n.value_with_arrow(11, 7, x, y, beat, arrow), n.value(11, 7, x, y, beat));
        assert!(close(a, b), "{a} vs {b}");
    }
}

// ── Sparkle dropout ──────────────────────────────

#[test]
fn sparkle_dropout_is_one_minus_the_flash() {
    let pts = vec![vec![(0.1, 0.5)], vec![(0.9, 0.5)]];
    let flash = series(&mut with_tex(&pts, tex(1, sparkly(), TexExt::default())), 2);
    let drop = series(&mut with_tex(&pts, tex(1, sparkly(), TexExt { sparkle_mode: 1, ..TexExt::default() })), 2);
    for (f, d) in flash.iter().zip(&drop) {
        assert!(close(f[0] + d[0], 200.0) && close(f[1] + d[1], 200.0), "{f:?} {d:?}");
    }
}

// ── Wave ─────────────────────────────────────────

/// Sample at (x, y) with `seed` and `phase`.
fn at_point(seed: u32, x: f32, y: f32, phase: f32) -> Sample {
    Sample { seed, x, y, phase }
}

#[test]
fn wave_soft_and_pump_shapes() {
    let p = wave_params(1.0, 0.5, 0.0);
    let s = at_point(1, 0.0, 0.0, 0.0);
    let w = |shape, beat| wave(&p, shape, WaveOffset::None, None, &s, beat, 0.0, false);
    assert!(close(w(WaveShape::Soft, 0.0), 1.0));
    assert!(close(w(WaveShape::Soft, 0.25), 0.5));
    assert!(close(w(WaveShape::Soft, 0.5), 0.0));
    assert!(close(w(WaveShape::Pump, 0.0), 1.0));
    assert!(close(w(WaveShape::Pump, 0.25), 0.75f32.powf(PUMP_EXPONENT)));
    assert!(close(w(WaveShape::Pump, 0.5), 0.5f32.powf(PUMP_EXPONENT)));
    // Through the engine (shape id 1 = soft, 2 = pump; beat 0.25 → f 0.25).
    let soft = vals(&mut with_tex(&[vec![(0.5, 0.5)]], tex(2, p, TexExt { wave_shape: 1, wave_offset: 0, ..TexExt::default() })), 0.25, 1);
    assert!(close(soft[0], 100.0), "{soft:?}");
    let pump = vals(&mut with_tex(&[vec![(0.5, 0.5)]], tex(2, p, TexExt { wave_shape: 2, wave_offset: 0, ..TexExt::default() })), 0.5, 1);
    assert!(close(pump[0], 200.0 * 0.5f32.powf(PUMP_EXPONENT)), "{pump:?}");
}

#[test]
fn wave_offset_none_keeps_every_head_in_sync() {
    let pts = vec![vec![(0.1, 0.5)], vec![(0.5, 0.5)], vec![(0.9, 0.5)]];
    let s = series(&mut with_tex(&pts, tex(2, wave_params(1.0, 0.5, 1.0), TexExt { wave_offset: 0, ..TexExt::default() })), 3);
    assert!(same(&s, 0, 1) && same(&s, 0, 2));
}

#[test]
fn wave_offset_random_matches_the_old_strobe() {
    let pts = vec![vec![(0.1, 0.5)], vec![(0.5, 0.5)], vec![(0.9, 0.5)]];
    let p = wave_params(1.0, 0.5, 1.0);
    let mut e = with_tex(&pts, tex(2, p, TexExt::default()));
    let key = e.effects[0].textures[0].key;
    for i in 0..48 {
        let beat = 0.03 + i as f32 * 0.075;
        let v = vals(&mut e, beat, 3);
        for g in 0..3 {
            let want = 200.0 * strobe(&p, sample_seed(1000 + g as u32, 0, key), beat, beat * 500.0, false);
            assert_eq!(v[g], want, "beat {beat}, fixture {g}");
        }
    }
}

#[test]
fn wave_offset_alternate_uses_the_unit_phase() {
    // Units with phase 0 and 0.5, hard flash 0.5: in antiphase.
    let pts = vec![vec![(0.1, 0.5)], vec![(0.9, 0.5)]];
    let ext = TexExt { unit: 1, wave_offset: 2, units: units(&[0.0, 0.5]), entries: vec![(0, ALL, 0), (1, ALL, 1)], ..TexExt::default() };
    let mut e = with_tex(&pts, tex(2, wave_params(1.0, 0.5, 0.0), ext));
    assert_eq!(vals(&mut e, 0.1, 2), vec![200.0, 0.0]);
    assert_eq!(vals(&mut e, 0.6, 2), vec![0.0, 200.0]);
    for f in series(&mut e, 2) {
        assert_eq!(f[0] + f[1], 200.0);
    }
}

#[test]
fn wave_offset_direction_travels_along_the_arrow() {
    // Arrow (0, 0.5) → (0.4, 0.5): one wavelength = 0.4; heads 0.1 apart
    // along it are a quarter period apart, heads across it are in sync.
    let arrow = (0.0, 0.5, 0.4, 0.5);
    let p = wave_params(1.0, 0.5, 0.0);
    let w = |s: &Sample, beat| wave(&p, WaveShape::Soft, WaveOffset::Direction, Some(arrow), s, beat, 0.0, false);
    let (a, b, c) = (at_point(1, 0.1, 0.5, 0.0), at_point(2, 0.2, 0.5, 0.0), at_point(3, 0.1, 0.9, 0.0));
    for i in 0..20 {
        let beat = i as f32 * 0.13;
        assert!(close(w(&b, beat + 0.25), w(&a, beat)), "quarter period at beat {beat}");
        assert!(close(w(&c, beat), w(&a, beat)), "across the arrow at beat {beat}");
    }
    // Without an arrow the direction offset is none.
    let none = wave(&p, WaveShape::Soft, WaveOffset::None, None, &b, 0.3, 0.0, false);
    assert_eq!(wave(&p, WaveShape::Soft, WaveOffset::Direction, None, &b, 0.3, 0.0, false), none);
    // Through the engine: head at the tail of the arrow at beat 0 → f 0 → 1;
    // a quarter wavelength further → f 0.75 (soft 0.5).
    let pts = vec![vec![(0.0, 0.5)], vec![(0.1, 0.5)], vec![(0.0, 0.9)]];
    let ext = TexExt { wave_shape: 1, wave_offset: 3, arrow: Some([0.0, 0.5, 0.4, 0.5]), ..TexExt::default() };
    let v = vals(&mut with_tex(&pts, tex(2, p, ext)), 0.0, 3);
    assert!(close(v[0], 200.0) && close(v[1], 100.0) && close(v[2], 200.0), "{v:?}");
}

// ── Old textures unchanged ───────────────────────

#[test]
fn default_tail_keeps_old_textures_bit_identical() {
    let pts = vec![vec![(0.1, 0.5)], vec![(0.7, 0.3)]];
    let cases: [(u8, [f32; TEXTURE_PARAM_COUNT]); 4] =
        [(0, noise_params()), (0, patchy()), (1, sparkly()), (2, wave_params(0.5, 0.3, 0.7))];
    for (kind, p) in cases {
        let mut e = with_tex(&pts, tex(kind, p, TexExt::default()));
        let key = e.effects[0].textures[0].key;
        for i in 0..48 {
            // Exact binary beats: the engine derives the same beat time from the ms.
            let beat = 0.03125 + i as f32 * 0.0625;
            let v = vals(&mut e, beat, 2);
            for (g, &(x, y)) in [(0.1f32, 0.5f32), (0.7, 0.3)].iter().enumerate() {
                let seed = sample_seed(1000 + g as u32, 0, key);
                let n = match kind {
                    0 => Noise::from_params(&p).value(seed, key, x, y, beat),
                    1 => sparkle(&p, seed, beat),
                    _ => strobe(&p, seed, beat, beat * 500.0, false),
                };
                // The engine applies the gain `1 − k (1 − n)` with k = 1.
                assert_eq!(v[g], 200.0 * gain(1.0, n), "kind {kind}, beat {beat}, fixture {g}");
            }
        }
    }
}

// ── Parsing ──────────────────────────────────────

/// A packet with one texture carrying every tail field.
fn full_tail() -> Vec<u8> {
    let ext = TexExt {
        unit: 4,
        sparkle_mode: 1,
        wave_shape: 2,
        wave_offset: 3,
        arrow: Some([0.1, 0.2, 0.3, 0.4]),
        units: vec![(7, 0.5, 0.6, 0.25), (8, f32::NAN, 0.1, f32::INFINITY)],
        entries: vec![(0, ALL, 0), (1, 2, 1)],
    };
    effects(&[Fx { texs: vec![tex(2, wave_params(1.0, 0.5, 0.0), ext)], ..fx(vec![]) }])
}

#[test]
fn parse_accepts_a_full_v8_texture_tail() {
    let mut e = heads(&two_by_two());
    assert_eq!(e.dispatch_bin(0x17, &full_tail()), 1);
    let t: &Texture = &e.effects[0].textures[0];
    assert_eq!(t.unit, crate::texture_units::TextureUnit::Cells);
    assert_eq!(t.sparkle_mode, crate::texture::SparkleMode::Dropout);
    assert_eq!((t.wave_shape, t.wave_offset), (WaveShape::Pump, WaveOffset::Direction));
    assert_eq!(t.arrow, Some((0.1, 0.2, 0.3, 0.4)));
    assert_eq!(t.units.ids, vec![7, 8]);
    assert_eq!(t.units.phase, vec![0.25, 0.0], "non-finite phase → 0");
    assert_eq!(t.units.lookup(0, 1), Some(0));
    assert_eq!(t.units.lookup(1, 2), Some(1));
    assert_eq!(t.units.lookup(1, 0), None);
    // Non-finite unit position: the head's own point.
    let s = t.sample(1, 2, 0.8, 0.9, || 0);
    assert_eq!((s.x, s.y), (0.8, 0.9));
}

#[test]
fn parse_rejects_truncated_tails_and_bad_arrows() {
    let mut e = heads(&two_by_two());
    let full = full_tail();
    // 25 bytes + 2 units × 16 + 2 entries × 6 of tail.
    let tail = 25 + 2 * 16 + 2 * 6;
    for cut in 1..=tail {
        assert_eq!(e.dispatch_bin(0x17, &full[..full.len() - cut]), -1, "cut {cut}");
    }
    // Unknown enum ids fall back to the first variant; a non-finite arrow is none.
    let ext = TexExt { unit: 9, sparkle_mode: 9, wave_shape: 9, wave_offset: 9, arrow: Some([0.0, f32::NAN, 1.0, 1.0]), ..TexExt::default() };
    assert_eq!(e.dispatch_bin(0x17, &effects(&[Fx { texs: vec![tex(0, patchy(), ext)], ..fx(vec![]) }])), 1);
    let t = &e.effects[0].textures[0];
    assert_eq!(t.unit, crate::texture_units::TextureUnit::Pixel);
    assert_eq!(t.sparkle_mode, crate::texture::SparkleMode::Flash);
    assert_eq!((t.wave_shape, t.wave_offset), (WaveShape::Hard, WaveOffset::None));
    assert_eq!(t.arrow, None);
    // hasArrow = 0: no arrow.
    e.dispatch_bin(0x17, &effects(&[Fx { texs: vec![tex(0, patchy(), TexExt::default())], ..fx(vec![]) }]));
    assert_eq!(e.effects[0].textures[0].arrow, None);
}
