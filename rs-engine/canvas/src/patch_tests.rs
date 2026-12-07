//! Tests of the incremental scene paths: `patch_scene` and the in-place
//! fast path of `sync_scene` must leave the canvas exactly as a fresh full
//! `sync_scene` does (fixtures, occlusion, records, hit tests, marquee,
//! scene layout), and a one-fixture patch must not cost O(all fixtures).

use crate::scene_codec::tests::{moves, payload, payload_with_refs, record};
use crate::wasm_bindings::WasmCanvas;

// ── Random scene model ──────────────────────────────────────────────────────

/// Small deterministic PRNG (xorshift64*), no external crates.
pub(crate) struct Rng(pub(crate) u64);

impl Rng {
    pub(crate) fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }
    /// Uniform in [lo, hi).
    pub(crate) fn f(&mut self, lo: f32, hi: f32) -> f32 {
        lo + (self.next() >> 40) as f32 / (1u64 << 24) as f32 * (hi - lo)
    }
    /// Uniform in [0, n).
    pub(crate) fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

/// Depths with ties and chains of near-equal values (within DEPTH_EPS of
/// each neighbour, but not of each other) to exercise the hit ordering.
const DEPTHS: [f32; 7] = [-0.5, 0.0, 0.00006, 0.00012, 0.00018, 0.3, 0.3];

/// Tiny SVG fixture body (one beam element).
const SVG: &str = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'><rect id='b0' width='10' height='10'/></svg>";

/// Inputs of one fixture record.
#[derive(Clone)]
struct Spec {
    id: String,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    angle: f32,
    /// Vertical squash of the matrix (projected faces), 1 = plain rotation.
    squash: f32,
    depth: f32,
    selected: bool,
    beams: usize,
    kind: bool,
    svg: bool,
}

impl Spec {
    fn random(r: &mut Rng, i: usize) -> Spec {
        // Clusters around a few centres so fixtures overlap.
        let (cx, cy) = [(0.3, 0.3), (0.5, 0.5), (0.7, 0.4), (0.4, 0.7)][r.below(4)];
        Spec {
            id: format!("f{i}"),
            x: cx + r.f(-0.08, 0.08),
            y: cy + r.f(-0.08, 0.08),
            w: r.f(0.3, 3.0),
            h: r.f(0.3, 1.5),
            angle: if r.below(3) == 0 { 0.0 } else { r.f(0.0, 6.283) },
            squash: if r.below(5) == 0 { r.f(0.0, 1.0) } else { 1.0 },
            depth: DEPTHS[r.below(DEPTHS.len())],
            selected: r.below(4) == 0,
            beams: r.below(4),
            kind: r.below(6) == 0,
            svg: r.below(12) == 0,
        }
    }

    /// Fixture-level JSON head of the record.
    fn head(&self) -> String {
        let (s, c) = self.angle.sin_cos();
        let t = [c, s, -s * self.squash, c * self.squash];
        let (px, py) = (self.x * 1000.0, self.y * 1000.0);
        let kind = if self.kind {
            format!(r#","body":[{{"type":"polyline","points":[[{},{}],[{},{}],[{},{}]],"width":6}}],"handles":[{{"id":"h0","x":{px},"y":{py},"role":"anchor"}},{{"id":"h1","x":{},"y":{py},"role":"vertex"}}]"#,
                px - 30.0, py, px, py + 15.0, px + 30.0, py - 5.0, px + 30.0)
        } else {
            String::new()
        };
        let svg = if self.svg { format!("\"{SVG}\"") } else { "null".into() };
        format!(r#"{{"id":"{}","name":"N","worldX":{},"worldY":{},"width":{},"height":{},"transform":[{},{},{},{}],"depth":{},"svg":{svg},"channelStart":0{kind}}}"#,
            self.id, self.x, self.y, self.w, self.h, t[0], t[1], t[2], t[3], self.depth)
    }

    /// Record bytes (beams = RGB pixels at distinct addresses).
    fn record(&self, base: u32) -> Vec<u8> {
        let ch: Vec<[(u32, [u8; 3]); 3]> = (0..self.beams as u32).map(|b| {
            let a = base + b * 3;
            [(a, [255, 0, 0]), (a + 1, [0, 255, 0]), (a + 2, [0, 0, 255])]
        }).collect();
        let beams: Vec<(f32, f32, &[(u32, [u8; 3])])> = ch.iter().enumerate()
            .map(|(b, c)| (b as f32 * 0.3 - 0.3, 0.0, &c[..])).collect();
        record(&self.head(), &beams)
    }

    /// One random edit: move, rotate, select, resize, beams, depth, svg.
    fn mutate(&mut self, r: &mut Rng, allow_fallback: bool) {
        let n = if allow_fallback { 8 } else { 5 };
        match r.below(n) {
            0 | 1 => { self.x += r.f(-0.05, 0.05); self.y += r.f(-0.05, 0.05); }
            2 => self.angle = r.f(0.0, 6.283),
            3 => self.selected = !self.selected,
            4 => self.w = r.f(0.3, 3.0),
            // Another instance count: scene rebuild, but still in place.
            5 => self.beams = (self.beams + 1 + r.below(3)) % 4,
            // Depth / svg change: the full-rebuild fallback.
            6 => self.depth = DEPTHS[r.below(DEPTHS.len())],
            _ => self.svg = !self.svg,
        }
    }
}

/// Records of all specs (keys 1…n, payload order = spec order).
fn records(specs: &[Spec]) -> Vec<(u32, Vec<u8>)> {
    specs.iter().enumerate().map(|(i, s)| (i as u32 + 1, s.record(i as u32 * 16))).collect()
}

/// Keys (1…n) of the selected specs.
fn selected_keys(specs: &[Spec]) -> Vec<u32> {
    specs.iter().enumerate().filter(|(_, s)| s.selected).map(|(i, _)| i as u32 + 1).collect()
}

/// Canvas with world 1000 × 1000 and an identity camera.
fn canvas() -> WasmCanvas {
    let mut c = WasmCanvas::new();
    c.render_state.world_w = 1000.0;
    c.render_state.world_h = 1000.0;
    c
}

// ── Comparison ──────────────────────────────────────────────────────────────

/// Asserts that two canvases answer identically everywhere the scene
/// matters: fixtures, records, hit tests, marquee and the built scene.
fn assert_same(a: &WasmCanvas, b: &WasmCanvas, r: &mut Rng, ctx: &str) {
    assert_eq!(a.fixtures.len(), b.fixtures.len(), "{ctx}: fixture count");
    for (i, (fa, fb)) in a.fixtures.iter().zip(&b.fixtures).enumerate() {
        assert_eq!(serde_json::to_string(fa).unwrap(), serde_json::to_string(fb).unwrap(), "{ctx}: fixture {i}");
        assert_eq!((fa.key, fa.occluded), (fb.key, fb.occluded), "{ctx}: key / occluded of {i} ({})", fa.id);
    }
    assert_eq!(a.records, b.records, "{ctx}: records");
    assert_eq!(a.payload_keys, b.payload_keys, "{ctx}: payload keys");
    assert_eq!(a.key_index, b.key_index, "{ctx}: key index");
    // Hit tests at fixture centres (overlaps) and random points.
    let mut points: Vec<(f32, f32)> = a.fixtures.iter().map(|f| (f.world_x * 1000.0, f.world_y * 1000.0)).collect();
    points.extend((0..400).map(|_| (r.f(150.0, 850.0), r.f(150.0, 850.0))));
    for &(x, y) in &points {
        assert_eq!(a.hit_stack(x, y), b.hit_stack(x, y), "{ctx}: hit stack at {x},{y}");
        assert_eq!(a.rotation_zone_at(x, y), b.rotation_zone_at(x, y), "{ctx}: rotation zone at {x},{y}");
        assert_eq!(a.hit_test_handle(x, y), b.hit_test_handle(x, y), "{ctx}: handle at {x},{y}");
    }
    for _ in 0..60 {
        let (x0, y0, x1, y1) = (r.f(100.0, 900.0), r.f(100.0, 900.0), r.f(100.0, 900.0), r.f(100.0, 900.0));
        assert_eq!(a.marquee_ids(x0, y0, x1, y1), b.marquee_ids(x0, y0, x1, y1), "{ctx}: marquee");
    }
    assert_eq!(a.scene_stale, b.scene_stale, "{ctx}: scene staleness");
    if !a.scene_stale { assert_same_scene(&a.scene, &b.scene, r, ctx); }
}

/// Asserts a hit-test-only mirror (after its deferred spatial updates)
/// answers every query like the full canvas: fixtures, records, hit
/// stacks, handles, rotation corners and marquee (no occlusion, no scene).
fn assert_same_hits(mirror: &mut WasmCanvas, full: &WasmCanvas, r: &mut Rng, ctx: &str) {
    // As the wasm queries do: few deferred updates stay deferred (answered from current nodes).
    mirror.prepare_queries();
    assert_eq!(mirror.fixtures.len(), full.fixtures.len(), "{ctx}: fixture count");
    for (i, (fa, fb)) in mirror.fixtures.iter().zip(&full.fixtures).enumerate() {
        assert_eq!(serde_json::to_string(fa).unwrap(), serde_json::to_string(fb).unwrap(), "{ctx}: fixture {i}");
        assert_eq!(fa.key, fb.key, "{ctx}: key of {i}");
    }
    assert_eq!(mirror.records, full.records, "{ctx}: records");
    let mut points: Vec<(f32, f32)> = full.fixtures.iter().map(|f| (f.world_x * 1000.0, f.world_y * 1000.0)).collect();
    points.extend((0..200).map(|_| (r.f(150.0, 850.0), r.f(150.0, 850.0))));
    for &(x, y) in &points {
        assert_eq!(mirror.hit_stack(x, y), full.hit_stack(x, y), "{ctx}: hit stack at {x},{y}");
        assert_eq!(mirror.rotation_zone_at(x, y), full.rotation_zone_at(x, y), "{ctx}: rotation zone at {x},{y}");
        assert_eq!(mirror.hit_test_handle(x, y), full.hit_test_handle(x, y), "{ctx}: handle at {x},{y}");
    }
    for _ in 0..30 {
        let (x0, y0, x1, y1) = (r.f(100.0, 900.0), r.f(100.0, 900.0), r.f(100.0, 900.0), r.f(100.0, 900.0));
        assert_eq!(mirror.marquee_ids(x0, y0, x1, y1), full.marquee_ids(x0, y0, x1, y1), "{ctx}: marquee");
    }
}

/// Asserts two built scenes derive the same layout and instances.
fn assert_same_scene(a: &crate::scene::Scene, b: &crate::scene::Scene, r: &mut Rng, ctx: &str) {
    assert_eq!(a.info.len(), b.info.len(), "{ctx}: scene size");
    for (i, (ia, ib)) in a.info.iter().zip(&b.info).enumerate() {
        assert_eq!((ia.inst_start, ia.inst_len, ia.aabb, ia.label_anchor), (ib.inst_start, ib.inst_len, ib.aabb, ib.label_anchor), "{ctx}: info {i}");
        assert_eq!((ia.t_crit, ia.built_widening, ia.dmx, ia.body_instanced, ia.body_segs, ia.stretch),
            (ib.t_crit, ib.built_widening, ib.dmx, ib.body_instanced, ib.body_segs, ib.stretch), "{ctx}: info {i}");
        // Direct indices may sit at another offset (in-place updates append), the values must match.
        let direct = |s: &crate::scene::Scene, x: &crate::scene::FixtureInfo| {
            if x.direct == u32::MAX { None } else { Some(s.direct[x.direct as usize..(x.direct + x.direct_len) as usize].to_vec()) }
        };
        assert_eq!(direct(a, ia), direct(b, ib), "{ctx}: direct {i}");
    }
    assert_eq!(a.inst.geom, b.inst.geom, "{ctx}: instance geometry");
    assert_eq!(a.inst.colors, b.inst.colors, "{ctx}: instance colours");
    assert_eq!(a.bounds, b.bounds, "{ctx}: bounds");
    assert_eq!(a.max_stretch, b.max_stretch, "{ctx}: max stretch");
    for _ in 0..40 {
        let (x0, y0) = (r.f(0.0, 1000.0), r.f(0.0, 1000.0));
        let env = rstar::AABB::from_corners([x0, y0], [x0 + r.f(0.0, 300.0), y0 + r.f(0.0, 300.0)]);
        let query = |s: &crate::scene::Scene| {
            let mut v: Vec<u32> = s.tree.locate_in_envelope_intersecting(&env).map(|n| n.index).collect();
            v.sort_unstable();
            v
        };
        assert_eq!(query(a), query(b), "{ctx}: draw bounds tree");
    }
}

// ── Equivalence ─────────────────────────────────────────────────────────────

/// Random scenes, random patches: `patch_scene` (records, selection by
/// key, position-only moves) and `sync_scene` (fast path, and with
/// reference parts after a reorder) match a fresh canvas that got the
/// complete payload and the selection.
#[test]
fn patches_match_a_full_sync() {
    for seed in 1..=6u64 {
        let mut r = Rng(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let n = 150 + r.below(150);
        let mut specs: Vec<Spec> = (0..n).map(|i| Spec::random(&mut r, i)).collect();
        // Even seeds keep the scene stale (the main-thread mirror never draws).
        let draws = seed % 2 == 1;
        let mut patched = canvas();
        let mut synced = canvas();
        // The main-thread hit-test mirror gets what `patched` gets.
        let mut mirror = canvas();
        mirror.hit_test_only = true;
        // Payload order of `synced` (reordered by reference payloads).
        let mut order: Vec<usize> = (0..n).collect();
        let full = payload(&records(&specs));
        patched.apply_scene(&full).unwrap();
        synced.apply_scene(&full).unwrap();
        mirror.apply_scene(&full).unwrap();
        mirror.apply_selected_keys(&selected_keys(&specs), &[], true);
        patched.apply_selected_keys(&selected_keys(&specs), &[], true);
        synced.apply_selected_keys(&selected_keys(&specs), &[], true);
        if draws { patched.ensure_scene(); synced.ensure_scene(); }
        for step in 0..25 {
            // Mostly in-place edits; every few steps one that forces the fallback.
            let allow_fallback = step % 6 == 5;
            let before: Vec<Spec> = specs.clone();
            let mut touched: Vec<usize> = (0..1 + r.below(5)).map(|_| r.below(n)).collect();
            touched.sort_unstable();
            touched.dedup();
            for &i in &touched { specs[i].mutate(&mut r, allow_fallback); }
            let all = records(&specs);
            // Records of changed content; position-only changes go as moves on odd steps.
            let mut patch: Vec<(u32, Vec<u8>)> = Vec::new();
            let mut moved: Vec<(u32, &[u8], f32, f32)> = Vec::new();
            for &i in &touched {
                let (a, b) = (&before[i], &specs[i]);
                let only_moved = (a.x, a.y) != (b.x, b.y) && a.angle == b.angle && a.w == b.w && a.h == b.h
                    && a.beams == b.beams && a.depth == b.depth && a.svg == b.svg && !a.kind && !b.kind;
                if only_moved && step % 2 == 1 {
                    moved.push((all[i].0, &all[i].1, b.x, b.y));
                } else if all[i].1 != a.record(i as u32 * 16) {
                    patch.push(all[i].clone());
                }
            }
            patched.apply_patch(&payload(&patch)).unwrap();
            patched.apply_moves(&moves(&moved)).unwrap();
            mirror.apply_patch(&payload(&patch)).unwrap();
            mirror.apply_moves(&moves(&moved)).unwrap();
            // Selection changes as key diffs.
            let (sel_before, sel_after) = (selected_keys(&before), selected_keys(&specs));
            let added: Vec<u32> = sel_after.iter().copied().filter(|k| !sel_before.contains(k)).collect();
            let removed: Vec<u32> = sel_before.iter().copied().filter(|k| !sel_after.contains(k)).collect();
            patched.apply_selected_keys(&added, &removed, false);
            synced.apply_selected_keys(&added, &removed, false);
            mirror.apply_selected_keys(&added, &removed, false);
            // `synced`: every fourth step a reorder whose unchanged records are references.
            if step % 4 == 3 {
                for k in (1..order.len()).rev() { order.swap(k, r.below(k + 1)); }
                let changed: std::collections::HashSet<u32> = touched.iter().map(|&i| i as u32 + 1).collect();
                let refs: std::collections::HashSet<u32> = (1..=n as u32).filter(|k| !changed.contains(k)).collect();
                let reordered: Vec<(u32, Vec<u8>)> = order.iter().map(|&i| all[i].clone()).collect();
                synced.apply_scene(&payload_with_refs(&reordered, &refs)).unwrap();
            } else {
                let current: Vec<(u32, Vec<u8>)> = order.iter().map(|&i| all[i].clone()).collect();
                synced.apply_scene(&payload(&current)).unwrap();
            }
            let mut fresh = canvas();
            fresh.apply_scene(&payload(&all)).unwrap();
            fresh.apply_selected_keys(&sel_after, &[], true);
            let mut fresh_ordered = canvas();
            fresh_ordered.apply_scene(&payload(&order.iter().map(|&i| all[i].clone()).collect::<Vec<_>>())).unwrap();
            fresh_ordered.apply_selected_keys(&sel_after, &[], true);
            if draws {
                patched.ensure_scene();
                synced.ensure_scene();
                fresh.ensure_scene();
                fresh_ordered.ensure_scene();
            }
            let ctx = format!("seed {seed} step {step}");
            assert_same(&patched, &fresh, &mut r, &format!("{ctx} patch"));
            // Every other step the mirror is queried (deferred updates pile up in between).
            if step % 2 == 0 { assert_same_hits(&mut mirror, &fresh, &mut r, &format!("{ctx} mirror")); }
            assert_same(&synced, &fresh_ordered, &mut r, &format!("{ctx} sync"));
        }
    }
}

/// References to records the canvas does not hold, unknown or repeated
/// move keys and reference parts in a patch fail and leave the scene as it was.
#[test]
fn bad_references_and_moves_leave_the_scene_unchanged() {
    let mut r = Rng(7);
    let specs: Vec<Spec> = (0..30).map(|i| Spec::random(&mut r, i)).collect();
    let all = records(&specs);
    let mut c = canvas();
    c.apply_scene(&payload(&all)).unwrap();
    c.ensure_scene();
    let mut reference = canvas();
    reference.apply_scene(&payload(&all)).unwrap();
    reference.ensure_scene();
    // A reference whose version the canvas does not hold.
    let mut changed = all.clone();
    changed[2].1.push(0);
    let refs: std::collections::HashSet<u32> = [3u32].into_iter().collect();
    assert!(c.apply_scene(&payload_with_refs(&changed, &refs)).is_err());
    assert_same(&c, &reference, &mut r, "unknown reference");
    assert!(c.apply_patch(&payload_with_refs(&all[..1], &[1u32].into_iter().collect())).is_ok(), "known reference in a patch is a no-op");
    assert_same(&c, &reference, &mut r, "known reference in a patch");
    assert!(c.apply_moves(&moves(&[(5, &all[4].1, 0.5, 0.5), (999, &all[4].1, 0.5, 0.5)])).is_err());
    assert_same(&c, &reference, &mut r, "unknown move key");
    assert!(c.apply_moves(&moves(&[(5, &all[4].1, 0.5, 0.5), (5, &all[4].1, 0.5, 0.5)])).is_err());
    assert_same(&c, &reference, &mut r, "repeated move key");
    // Selection keys of fixtures not in the scene are kept for later records only.
    c.apply_selected_keys(&[777], &[], false);
    assert!(c.fixtures.iter().all(|f| !f.selected));
}

/// A patch with an unknown or repeated key, or a broken payload, fails and
/// leaves the scene as it was.
#[test]
fn bad_patches_leave_the_scene_unchanged() {
    let mut r = Rng(42);
    let mut specs: Vec<Spec> = (0..40).map(|i| Spec::random(&mut r, i)).collect();
    let mut c = canvas();
    c.apply_scene(&payload(&records(&specs))).unwrap();
    c.ensure_scene();
    let mut reference = canvas();
    reference.apply_scene(&payload(&records(&specs))).unwrap();
    reference.ensure_scene();
    specs[3].x += 0.01;
    let moved = specs[3].record(3 * 16);
    // Unknown key 999 after a valid change: nothing applied.
    assert!(c.apply_patch(&payload(&[(4, moved.clone()), (999, moved.clone())])).is_err());
    assert_same(&c, &reference, &mut r, "unknown key");
    assert!(c.apply_patch(&payload(&[(4, moved.clone()), (4, moved.clone())])).is_err());
    assert_same(&c, &reference, &mut r, "repeated key");
    let mut truncated = payload(&[(4, moved.clone())]);
    truncated.truncate(truncated.len() - 2);
    assert!(c.apply_patch(&truncated).is_err());
    assert_same(&c, &reference, &mut r, "truncated");
    // A JSON-synced scene has no records to patch.
    let mut json = canvas();
    json.sync_fixtures(r#"[{"id":"a","name":"","worldX":0.5,"worldY":0.5,"width":1,"height":1,"svg":null,"channelStart":0}]"#).unwrap();
    assert!(json.apply_patch(&payload(&[(1, moved)])).is_err());
    // An empty patch is a no-op.
    c.apply_patch(&payload(&[])).unwrap();
    assert_same(&c, &reference, &mut r, "empty patch");
}

// ── Scaling ─────────────────────────────────────────────────────────────────

/// 200k single-head fixtures: patching one moved fixture must cost far
/// less than rebuilding the fixture list (catches a regression to O(n)).
#[test]
fn one_fixture_patch_does_not_scale_with_the_scene() {
    const N: u32 = 200_000;
    const COLS: u32 = 500;
    let head = |i: u32, dx: f32| {
        let (x, y) = ((i % COLS) as f32 * 0.002 + 0.001 + dx, (i / COLS) as f32 * 0.002 + 0.001);
        format!(r#"{{"id":"p{i}","name":"P","worldX":{x},"worldY":{y},"width":1,"height":1,"svg":null,"channelStart":0}}"#)
    };
    let pixel = |i: u32, dx: f32| {
        let a = i * 3;
        record(&head(i, dx), &[(0.0, 0.0, &[(a, [255, 0, 0]), (a + 1, [0, 255, 0]), (a + 2, [0, 0, 255])])])
    };
    let mut c = WasmCanvas::new();
    // 0.002 world units = 40 px: neighbours (half size 18 px) overlap only when moved.
    c.render_state.world_w = 20_000.0;
    c.render_state.world_h = 20_000.0;
    c.apply_scene(&payload(&(0..N).map(|i| (i + 1, pixel(i, 0.0))).collect::<Vec<_>>())).unwrap();
    c.ensure_scene();

    // Reference: one full rebuild of the same fixture list.
    let list = c.fixtures.clone();
    let t = std::time::Instant::now();
    c.load_fixtures(list);
    c.ensure_scene();
    let rebuild = t.elapsed().as_secs_f64();

    // Fastest of several one-fixture patches (each a new position).
    let mut best = f64::INFINITY;
    for k in 1..=8 {
        let p = payload(&[(1001, pixel(1000, k as f32 * 0.0007))]);
        let t = std::time::Instant::now();
        c.apply_patch(&p).unwrap();
        best = best.min(t.elapsed().as_secs_f64());
    }
    println!("200k fixtures: rebuild {:.1} ms, one-fixture patch {:.3} ms", rebuild * 1e3, best * 1e3);
    assert!(best * 20.0 < rebuild, "patch {:.3} ms vs rebuild {:.1} ms", best * 1e3, rebuild * 1e3);
    // The moved fixture is found at its new place.
    let f = &c.fixtures[c.key_index[&1001]];
    assert!(c.hit_stack(f.world_x * 20_000.0, f.world_y * 20_000.0).iter().any(|id| id == "p1000"));
}

/// 200k pixels: a reorder sent as references (no record bytes) must cost far
/// less than a complete payload (catches decoding or per-fixture hashing of
/// known records), and a hit-test mirror defers its tree work entirely.
#[test]
fn reference_reorder_does_not_decode_the_scene() {
    const N: u32 = 200_000;
    let head = |i: u32| format!(r#"{{"id":"p{i}","name":"P","worldX":{},"worldY":{},"width":1,"height":1,"svg":null,"channelStart":0}}"#,
        (i % 500) as f32 * 0.002 + 0.001, (i / 500) as f32 * 0.002 + 0.001);
    let recs: Vec<(u32, Vec<u8>)> = (0..N).map(|i| (i + 1, record(&head(i), &[(0.0, 0.0, &[(i * 3, [255, 0, 0])])]))).collect();
    let full = payload(&recs);
    let mut c = WasmCanvas::new();
    c.render_state.world_w = 20_000.0;
    c.render_state.world_h = 20_000.0;
    c.hit_test_only = true;
    let t = std::time::Instant::now();
    c.apply_scene(&full).unwrap();
    let complete = t.elapsed().as_secs_f64();
    // Move the last record to the front, every record a reference.
    let mut reordered = recs.clone();
    reordered.rotate_right(1);
    let refs: std::collections::HashSet<u32> = (1..=N).collect();
    let p = payload_with_refs(&reordered, &refs);
    let t = std::time::Instant::now();
    c.apply_scene(&p).unwrap();
    let reorder = t.elapsed().as_secs_f64();
    println!("200k: complete payload {:.1} ms, reference reorder {:.1} ms", complete * 1e3, reorder * 1e3);
    assert!(reorder * 2.0 < complete, "reorder {:.1} ms vs complete {:.1} ms", reorder * 1e3, complete * 1e3);
    assert_eq!(c.fixtures[0].id, format!("p{}", N - 1));
    c.flush_spatial();
    assert_eq!(c.hit_stack(0.001 * 20_000.0, 0.001 * 20_000.0), vec!["p0".to_string()]);
}
