//! Tests of the per-pointer-move queries of the canvas: the rotation-corner
//! and kind-handle hit tests must answer exactly like the former scans over
//! all fixtures (kept below as reference implementations), on drawing
//! canvases and on the hit-test mirror with deferred updates, and must not
//! cost O(all fixtures) per call.

use crate::affine;
use crate::patch_tests::Rng;
use crate::scene_codec::tests::{moves, payload, record};
use crate::types::FixtureCanvasData;
use crate::wasm_bindings::WasmCanvas;

// ── Reference implementations (the former full scans) ──────────────────────

/// Rotation corner under a viewport point: every multi-beam fixture, nearest
/// (last drawn) first, exactly as `rotation_zone_at` did before the spatial
/// index answered it.
fn rotation_zone_scan(c: &WasmCanvas, vx: f32, vy: f32) -> Option<String> {
    let scale = c.render_state.scale;
    let (world_w, world_h) = (c.render_state.world_w, c.render_state.world_h);
    let wx = (vx - c.render_state.cam_x) / scale;
    let wy = (vy - c.render_state.cam_y) / scale;
    let hit_r = 8.0 / scale;
    let margin = 6.0 / scale;
    for fixture in c.fixtures.iter().rev().filter(|f| f.beams.len() > 1) {
        if fixture.is_kind() { continue; }
        let fx = fixture.world_x * world_w;
        let fy = fixture.world_y * world_h;
        let (hw, hh) = fixture.half_size();
        let m = fixture.matrix(affine::MIN_HALF_EXTENT);
        let dx = wx - fx;
        let dy = wy - fy;
        if affine::is_rotation(&m) {
            let Some((lx, ly)) = affine::inverse_apply(&m, dx, dy) else { continue };
            let corners = [(-hw - margin, -hh - margin), (hw + margin, -hh - margin), (-hw - margin, hh + margin), (hw + margin, hh + margin)];
            if corners.iter().any(|(cx, cy)| (lx - cx).abs() <= hit_r && (ly - cy).abs() <= hit_r) {
                return Some(fixture.id.clone());
            }
        } else {
            let (ex, ey) = affine::rect_half_extents(&m, hw, hh);
            let (ex, ey) = (ex + margin, ey + margin);
            let corners = [(-ex, -ey), (ex, -ey), (-ex, ey), (ex, ey)];
            if corners.iter().any(|(cx, cy)| (dx - cx).abs() <= hit_r && (dy - cy).abs() <= hit_r) {
                return Some(fixture.id.clone());
            }
        }
    }
    None
}

/// Kind handle under a viewport point: every fixture with handles in draw
/// order, as `hit_test_handle` scanned before.
fn handle_scan(c: &WasmCanvas, vx: f32, vy: f32) -> Option<String> {
    let scale = c.render_state.scale;
    let wx = (vx - c.render_state.cam_x) / scale;
    let wy = (vy - c.render_state.cam_y) / scale;
    let mut best: Option<(u8, f32, String)> = None;
    for f in c.fixtures.iter().filter(|f| !f.handles.is_empty()) {
        for h in f.handles.iter().filter(|h| h.active(f.selected, f.edit_mode)) {
            let (prio, r) = if h.role == "midpoint" { (1u8, 8.0 / scale) } else { (0u8, 10.0 / scale) };
            let d = (wx - h.x).powi(2) + (wy - h.y).powi(2);
            if d > r * r { continue; }
            let better = match &best {
                None => true,
                Some((bp, bd, _)) => prio < *bp || (prio == *bp && d < *bd),
            };
            if better { best = Some((prio, d, format!("{}\u{1f}{}", f.id, h.id))); }
        }
    }
    best.map(|(_, _, id)| id)
}

// ── Random scenes ───────────────────────────────────────────────────────────

/// Matrix of a random fixture: rotations, mirrored, skewed / squashed
/// (projected faces), collapsed (long axis towards the camera) and huge.
fn random_transform(r: &mut Rng) -> [f32; 4] {
    let (s, c) = r.f(0.0, 6.283).sin_cos();
    match r.below(7) {
        0 | 1 => [c, s, -s, c],
        2 => [1.0, 0.0, 0.0, 1.0],
        // Mirrored (negative determinant).
        3 => [c, s, s, -c],
        // Squashed / skewed projection.
        4 => { let k = r.f(0.0, 1.0); [c, s * k, -s, c * k + r.f(-0.3, 0.3)] }
        // Collapsed to a line or a point.
        5 => if r.below(2) == 0 { [0.0, 0.0, 0.0, 1.0] } else { [0.0, 0.0, 0.0, 0.0] },
        _ => [c * 3.0, s * 3.0, -s * 3.0, c * 3.0],
    }
}

/// JSON of one random fixture: classic (0–3 beams, tiny to large) or kind
/// (body, anchor / vertex / midpoint handles, sometimes in edit mode).
fn random_fixture(r: &mut Rng, i: usize) -> String {
    let (cx, cy) = [(0.3, 0.3), (0.5, 0.5), (0.7, 0.4), (0.4, 0.7)][r.below(4)];
    let (x, y) = (cx + r.f(-0.06, 0.06), cy + r.f(-0.06, 0.06));
    let (w, h) = match r.below(4) {
        0 => (r.f(0.0, 0.02), r.f(0.0, 0.02)),
        _ => (r.f(0.2, 3.0), r.f(0.2, 1.5)),
    };
    let t = random_transform(r);
    let depth = [-0.5, 0.0, 0.0, 0.00006, 0.3][r.below(5)];
    let selected = r.below(3) == 0;
    let beams = (0..r.below(4)).map(|b| format!(r#"{{"id":"{b}","localX":{},"localY":0}}"#, b as f32 * 0.3 - 0.3))
        .collect::<Vec<_>>().join(",");
    let kind = if r.below(5) == 0 {
        let (px, py) = (x * 1000.0, y * 1000.0);
        let roles = ["anchor", "vertex", "midpoint"];
        let handles = (0..1 + r.below(3)).map(|k| format!(r#"{{"id":"h{k}","x":{},"y":{},"role":"{}"}}"#,
            px + r.f(-20.0, 20.0), py + r.f(-20.0, 20.0), roles[r.below(3)])).collect::<Vec<_>>().join(",");
        format!(r#","body":[{{"type":"polyline","points":[[{},{py}],[{},{py}]],"width":6}}],"handles":[{handles}],"editMode":{}"#,
            px - 20.0, px + 20.0, r.below(4) == 0)
    } else { String::new() };
    format!(r#"{{"id":"f{i}","name":"","worldX":{x},"worldY":{y},"width":{w},"height":{h},"transform":[{},{},{},{}],"depth":{depth},"selected":{selected},"svg":null,"channelStart":0,"beams":[{beams}]{kind}}}"#,
        t[0], t[1], t[2], t[3])
}

/// Camera presets: every zoom tier (far, mid, near, very near) with offsets.
const CAMERAS: [(f32, f32, f32); 5] = [(0.0, 0.0, 1.0), (-120.0, 40.0, 0.08), (30.0, -60.0, 0.4), (-900.0, -700.0, 3.0), (-6000.0, -5000.0, 12.0)];

/// Viewport points worth testing: random ones plus points around every
/// fixture's corners (rotation zones) and handles.
fn probe_points(c: &WasmCanvas, r: &mut Rng) -> Vec<(f32, f32)> {
    let rs = &c.render_state;
    let to_view = |wx: f32, wy: f32| (wx * rs.scale + rs.cam_x, wy * rs.scale + rs.cam_y);
    let mut pts: Vec<(f32, f32)> = (0..200).map(|_| to_view(r.f(150.0, 850.0), r.f(150.0, 850.0))).collect();
    for f in &c.fixtures {
        let (fx, fy) = (f.world_x * rs.world_w, f.world_y * rs.world_h);
        let (hw, hh) = f.half_size();
        let m = f.matrix(affine::MIN_HALF_EXTENT);
        let (ex, ey) = affine::rect_half_extents(&m, hw, hh);
        for (sx, sy) in [(-1.0, -1.0), (1.0, -1.0), (-1.0, 1.0), (1.0, 1.0)] {
            // Rotated corner and projected-bounds corner, jittered by up to ±20 view px.
            let (ax, ay) = affine::apply(&m, sx * (hw + 6.0 / rs.scale), sy * (hh + 6.0 / rs.scale));
            for (wx, wy) in [(fx + ax, fy + ay), (fx + sx * (ex + 6.0 / rs.scale), fy + sy * (ey + 6.0 / rs.scale))] {
                let (vx, vy) = to_view(wx, wy);
                pts.push((vx + r.f(-20.0, 20.0), vy + r.f(-20.0, 20.0)));
            }
        }
        for h in &f.handles {
            let (vx, vy) = to_view(h.x, h.y);
            pts.push((vx + r.f(-12.0, 12.0), vy + r.f(-12.0, 12.0)));
        }
    }
    pts
}

/// Asserts that the indexed queries answer like the scans at every probe point.
fn assert_queries_match(c: &mut WasmCanvas, r: &mut Rng, ctx: &str) {
    let pts = probe_points(c, r);
    let mut zones = 0;
    for (vx, vy) in pts {
        let want = rotation_zone_scan(c, vx, vy);
        if want.is_some() { zones += 1; }
        assert_eq!(c.hit_test_rotation_zone(vx, vy), want, "{ctx}: rotation zone at ({vx}, {vy})");
        assert_eq!(c.hit_test_handle(vx, vy), handle_scan(c, vx, vy), "{ctx}: handle at ({vx}, {vy})");
    }
    assert!(zones > 0, "{ctx}: no probe point hit a rotation zone");
}

/// Canvas with world 1000 × 1000.
fn canvas() -> WasmCanvas {
    let mut c = WasmCanvas::new();
    c.render_state.world_w = 1000.0;
    c.render_state.world_h = 1000.0;
    c
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[test]
fn indexed_queries_match_the_scans() {
    let mut r = Rng(0x5eed_1234_abcd_0001);
    for round in 0..12 {
        let n = 20 + r.below(120);
        let json = format!("[{}]", (0..n).map(|i| random_fixture(&mut r, i)).collect::<Vec<_>>().join(","));
        let fixtures: Vec<FixtureCanvasData> = serde_json::from_str(&json).unwrap();
        let mut c = canvas();
        c.load_fixtures(fixtures);
        for &(x, y, s) in &CAMERAS {
            c.set_camera(x, y, s);
            assert_queries_match(&mut c, &mut r, &format!("round {round} scale {s}"));
        }
        // Selection changes (JSON path) move anchors in and out of the index.
        let ids = js_ids(&c, &mut r);
        c.fixtures.iter_mut().for_each(|f| f.selected = ids.contains(&f.id));
        c.rebuild_query_indices();
        c.set_camera(0.0, 0.0, 1.0);
        assert_queries_match(&mut c, &mut r, &format!("round {round} reselected"));
    }
}

/// A random subset of the fixture ids.
fn js_ids(c: &WasmCanvas, r: &mut Rng) -> std::collections::HashSet<String> {
    c.fixtures.iter().filter(|_| r.below(3) == 0).map(|f| f.id.clone()).collect()
}

#[test]
fn mirror_with_deferred_updates_matches_the_scans() {
    let mut r = Rng(0x0dd_beef_2222_0003);
    // Keyed records (scene payload) on a hit-test mirror; moves and
    // selection changes stay deferred until the next query.
    let specs: Vec<String> = (0..80).map(|i| {
        let mut j = random_fixture(&mut r, i);
        // Records carry beams in the binary part; drop the JSON beams.
        let at = j.find(r#","beams":["#).unwrap();
        let end = at + j[at..].find(']').unwrap() + 1;
        j.replace_range(at..end, "");
        j
    }).collect();
    let beam_counts: Vec<usize> = (0..specs.len()).map(|_| r.below(4)).collect();
    let recs: Vec<(u32, Vec<u8>)> = specs.iter().zip(&beam_counts).enumerate().map(|(i, (head, &n))| {
        let ch: Vec<[(u32, [u8; 3]); 1]> = (0..n as u32).map(|b| [(i as u32 * 8 + b, [255, 255, 255])]).collect();
        let beams: Vec<(f32, f32, &[(u32, [u8; 3])])> = ch.iter().enumerate().map(|(b, c)| (b as f32 * 0.3 - 0.3, 0.0, &c[..])).collect();
        (i as u32 + 1, record(head, &beams))
    }).collect();
    let mut c = canvas();
    c.set_hit_test_only(true);
    c.apply_scene(&payload(&recs)).unwrap();
    assert_queries_match(&mut c, &mut r, "mirror loaded");
    for step in 0..6 {
        // A few moves (deferred node updates), then a bulk move (rebuild).
        let count = if step % 3 == 2 { 40 } else { 1 + r.below(4) };
        let mut picked: Vec<usize> = (0..recs.len()).collect();
        for k in (1..picked.len()).rev() { picked.swap(k, r.below(k + 1)); }
        let items: Vec<(u32, &[u8], f32, f32)> = picked[..count].iter()
            .map(|&i| (recs[i].0, &recs[i].1[..], r.f(0.2, 0.8), r.f(0.2, 0.8))).collect();
        c.apply_moves(&moves(&items)).unwrap();
        let added: Vec<u32> = (0..3).map(|_| 1 + r.below(recs.len()) as u32).collect();
        let removed: Vec<u32> = (0..3).map(|_| 1 + r.below(recs.len()) as u32).collect();
        c.apply_selected_keys(&added, &removed, step == 4);
        for &(x, y, s) in &CAMERAS[..3] {
            c.set_camera(x, y, s);
            assert_queries_match(&mut c, &mut r, &format!("mirror step {step} scale {s}"));
        }
    }
}

/// Per-call time of the indexed queries must not grow with the scene: a
/// 100× larger scene of the same density (strips of 170 beams, unselected
/// kind fixtures with handles, the same few selected) costs far less than 100× per
/// call. The probes stay inside the region both scenes cover.
#[test]
fn pointer_queries_do_not_scale_with_the_scene() {
    let per_call = |n: usize| -> (f64, f64) {
        let json = format!("[{}]", (0..n).map(|i| {
            // Fixed 25 px grid, 20 columns wide: a larger scene only adds rows.
            let (px, py) = (12.5 + (i % 20) as f32 * 25.0, 12.5 + (i / 20) as f32 * 25.0);
            let (x, y) = (px / 1000.0, py / 1000.0);
            if i % 2 == 0 {
                let beams = (0..170).map(|b| format!(r#"{{"id":"{b}","localX":0,"localY":0}}"#)).collect::<Vec<_>>().join(",");
                format!(r#"{{"id":"m{i}","name":"","worldX":{x},"worldY":{y},"width":0.2,"height":0.3,"svg":null,"channelStart":0,"beams":[{beams}]}}"#)
            } else {
                format!(r#"{{"id":"k{i}","name":"","worldX":{x},"worldY":{y},"width":0.2,"height":0.2,"svg":null,"channelStart":0,"selected":{},
                    "body":[{{"type":"circle","center":[{px},{py}],"radius":4}}],"handles":[{{"id":"a","x":{px},"y":{py},"role":"anchor"}}]}}"#, i < 200 && i % 10 == 1)
            }
        }).collect::<Vec<_>>().join(","));
        let mut c = canvas();
        c.load_fixtures(serde_json::from_str(&json).unwrap());
        let (mut rot, mut hnd) = (f64::MAX, f64::MAX);
        for _ in 0..5 {
            let t = std::time::Instant::now();
            for k in 0..200 { std::hint::black_box(c.hit_test_rotation_zone(10.0 + (k % 20) as f32 * 24.0, 10.0 + (k / 20) as f32 * 24.0)); }
            rot = rot.min(t.elapsed().as_secs_f64() / 200.0);
            let t = std::time::Instant::now();
            for k in 0..200 { std::hint::black_box(c.hit_test_handle(10.0 + (k % 20) as f32 * 24.0, 10.0 + (k / 20) as f32 * 24.0)); }
            hnd = hnd.min(t.elapsed().as_secs_f64() / 200.0);
        }
        (rot, hnd)
    };
    let (small_rot, small_hnd) = per_call(200);
    let (large_rot, large_hnd) = per_call(20_000);
    println!("rotation zone {:.4} → {:.4} ms, handle {:.5} → {:.5} ms", small_rot * 1e3, large_rot * 1e3, small_hnd * 1e3, large_hnd * 1e3);
    // A scan is ~100× slower on the large scene; the index only adds tree depth.
    assert!(large_rot < small_rot * 15.0 + 5e-6, "rotation zone {:.4} ms vs {:.4} ms", large_rot * 1e3, small_rot * 1e3);
    assert!(large_hnd < small_hnd * 15.0 + 5e-6, "handle {:.5} ms vs {:.5} ms", large_hnd * 1e3, small_hnd * 1e3);
}

/// Timing at the 1M-channel scene (1,959 strips × 170 heads) and at 333k
/// single-beam fixtures: `cargo test --release -- --ignored --nocapture query_timing`.
#[test]
#[ignore]
fn query_timing() {
    let strips: Vec<(u32, Vec<u8>)> = (0..1959u32).map(|i| {
        let x = 0.05 + (i % 45) as f32 * 0.02;
        let y = 0.05 + (i / 45) as f32 * 0.02;
        let head = format!(r#"{{"id":"m{i}","name":"M","worldX":{x},"worldY":{y},"width":1.3,"height":2.3,"svg":null,"channelStart":0}}"#);
        let ch: Vec<[(u32, [u8; 3]); 3]> = (0..170u32).map(|h| { let b = i * 512 + h * 3; [(b, [255, 0, 0]), (b + 1, [0, 255, 0]), (b + 2, [0, 0, 255])] }).collect();
        let beams: Vec<(f32, f32, &[(u32, [u8; 3])])> = ch.iter().enumerate().map(|(h, c)| ((h % 10) as f32 / 10.0 - 0.45, (h / 10) as f32 / 17.0 - 0.47, &c[..])).collect();
        (i + 1, record(&head, &beams))
    }).collect();
    let pixels: Vec<(u32, Vec<u8>)> = (0..333_000u32).map(|i| {
        let x = 0.02 + (i % 577) as f32 / 577.0 * 0.96;
        let y = 0.02 + (i / 577) as f32 / 577.0 * 0.96;
        let head = format!(r#"{{"id":"p{i}","name":"P","worldX":{x},"worldY":{y},"width":0.1,"height":0.1,"svg":null,"channelStart":0}}"#);
        let ch = [(i * 3, [255, 0, 0]), (i * 3 + 1, [0, 255, 0]), (i * 3 + 2, [0, 0, 255])];
        (i + 1, record(&head, &[(0.0, 0.0, &ch[..])]))
    }).collect();
    for (name, recs) in [("1,959 strips", strips), ("333k pixels", pixels)] {
        let mut c = WasmCanvas::new();
        c.render_state.world_w = 3000.0;
        c.render_state.world_h = 3000.0;
        c.set_hit_test_only(true);
        c.apply_scene(&payload(&recs)).unwrap();
        let _ = c.hit_test(0.0, 0.0);
        let time = |f: &mut dyn FnMut(f32)| { let t = std::time::Instant::now(); for k in 0..200 { f(10.0 + k as f32 * 7.0) } t.elapsed().as_secs_f64() * 1e3 / 200.0 };
        let scan = time(&mut |x| { std::hint::black_box(rotation_zone_scan(&c, x, 400.0)); });
        let rot = time(&mut |x| { std::hint::black_box(c.rotation_zone_at(x, 400.0)); });
        let hit = time(&mut |x| { std::hint::black_box(c.hit_stack(x, 400.0)); });
        let hscan = time(&mut |x| { std::hint::black_box(handle_scan(&c, x, 400.0)); });
        let hnd = time(&mut |x| { std::hint::black_box(c.hit_test_handle(x, 400.0)); });
        println!("{name}: rotation zone scan {scan:.4} ms → indexed {rot:.4} ms; handle scan {hscan:.4} → {hnd:.4} ms; hit stack {hit:.4} ms");
    }
}
