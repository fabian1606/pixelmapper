// ── Output layer tests ───────────────────────────
//
// Golden vectors shared with vitest (`output_layers_vectors.json`): the same
// cases are checked against the former main-thread JS path and the WASM
// engine in `app/utils/engine/output-layers.test.ts`.

use super::*;
use crate::engine::EffectEngine;
use serde_json::Value;

const VECTORS: &str = include_str!("output_layers_vectors.json");

/// Bytes of a JSON array of numbers.
fn bytes(v: &Value) -> Vec<u8> {
    v.as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u8).collect()
}

/// Packet 0x19 payload: `u32 count; { u32 dmxIndex; u8 value }`.
fn overrides_packet(entries: &Value) -> Vec<u8> {
    let list = entries.as_array().unwrap();
    let mut b = (list.len() as u32).to_le_bytes().to_vec();
    for e in list {
        b.extend_from_slice(&(e[0].as_u64().unwrap() as u32).to_le_bytes());
        b.push(e[1].as_u64().unwrap() as u8);
    }
    b
}

/// Packet 0x1A payload: `f32 halfPeriodMs; u32 count; { u32 dmxIndex; u8 on; u8 off }`.
fn highlight_packet(h: &Value) -> Vec<u8> {
    let slots = h["slots"].as_array().unwrap();
    let mut b = (h["halfPeriodMs"].as_f64().unwrap() as f32).to_le_bytes().to_vec();
    b.extend_from_slice(&(slots.len() as u32).to_le_bytes());
    for s in slots {
        b.extend_from_slice(&(s[0].as_u64().unwrap() as u32).to_le_bytes());
        b.push(s[1].as_u64().unwrap() as u8);
        b.push(s[2].as_u64().unwrap() as u8);
    }
    b
}

/// Every vector: packets parsed by the engine, layers applied to the frame.
#[test]
fn golden_vectors() {
    let table: Value = serde_json::from_str(VECTORS).unwrap();
    for c in table["cases"].as_array().unwrap() {
        let mut engine = EffectEngine::new();
        let n_over = c["overrides"].as_array().unwrap().len() as i32;
        let n_slots = c["highlight"]["slots"].as_array().unwrap().len() as i32;
        assert_eq!(engine.dispatch_bin(0x19, &overrides_packet(&c["overrides"])), n_over, "{}", c["name"]);
        assert_eq!(engine.dispatch_bin(0x1A, &highlight_packet(&c["highlight"])), n_slots, "{}", c["name"]);
        let mut dmx = bytes(&c["dmx"]);
        engine.output.apply(&mut dmx, c["wallMs"].as_f64().unwrap());
        assert_eq!(dmx, bytes(&c["expected"]), "{}", c["name"]);
    }
}

/// 2 Hz, 50 % duty, phase on the Unix epoch like `highlightPhaseOn(Date.now())`.
#[test]
fn highlight_phase_matches_js_floor_modulo() {
    let layers = OutputLayers::default();
    for (ms, on) in [(0.0, true), (249.9, true), (250.0, false), (499.0, false), (500.0, true), (-1.0, false), (-251.0, true)] {
        assert_eq!(layers.highlight_on(ms), on, "{ms}");
    }
    // Date.now() scale stays exact in f64.
    assert!(layers.highlight_on(1_762_790_400_125.0));
    assert!(!layers.highlight_on(1_762_790_400_375.0));
}

/// Empty packets clear the layers; truncated or oversized payloads are rejected.
#[test]
fn packets_replace_and_reject_malformed() {
    let mut e = EffectEngine::new();
    assert_eq!(e.dispatch_bin(0x19, &[1, 0, 0, 0, 3, 0, 0, 0, 9]), 1);
    assert_eq!(e.output.overrides(), &[(3, 9)]);
    assert_eq!(e.dispatch_bin(0x19, &[0, 0, 0, 0]), 0);
    assert!(e.output.overrides().is_empty());
    // Truncated entry, trailing byte, bogus count, empty payload.
    assert_eq!(e.dispatch_bin(0x19, &[1, 0, 0, 0, 3, 0, 0, 0]), -1);
    assert_eq!(e.dispatch_bin(0x19, &[0, 0, 0, 0, 7]), -1);
    assert_eq!(e.dispatch_bin(0x19, &[255, 255, 255, 255]), -1);
    assert_eq!(e.dispatch_bin(0x19, &[]), -1);
    let mut h = 250f32.to_le_bytes().to_vec();
    h.extend_from_slice(&[1, 0, 0, 0, 2, 0, 0, 0, 255, 0]);
    assert_eq!(e.dispatch_bin(0x1A, &h), 1);
    assert_eq!(e.output.highlight(), &[HighlightSlot { index: 2, on: 255, off: 0 }]);
    assert_eq!(e.dispatch_bin(0x1A, &h[..h.len() - 1]), -1);
    assert_eq!(e.dispatch_bin(0x1A, &[0, 0]), -1);
}

/// Through `render`: the layers land in `dmx_buffer` after the remap, the
/// wall clock drives the blink, and overrides on unpatched channels work.
#[test]
fn render_writes_final_output() {
    let mut e = EffectEngine::new();
    // One DIMMER channel at dmx 0 with a static chaser value of 200, range 0–255.
    // Layout v4: count, group, hash, channels; dmx, type, x/y/z, resolution, no fine bytes, range, head.
    let mut layout = 12f32.to_le_bytes().to_vec();
    layout.extend_from_slice(&1u32.to_le_bytes());
    layout.extend_from_slice(&0u32.to_le_bytes());
    layout.extend_from_slice(&1000u32.to_le_bytes());
    layout.extend_from_slice(&1u32.to_le_bytes());
    layout.extend_from_slice(&0u32.to_le_bytes());
    layout.push(13);
    for v in [0.5f32, 0.5, 0.0] { layout.extend_from_slice(&v.to_le_bytes()); }
    layout.push(1);
    layout.extend_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
    layout.extend_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
    layout.extend_from_slice(&[0, 255]);
    layout.extend_from_slice(&0u32.to_le_bytes());
    assert_eq!(e.dispatch_bin(0x14, &layout), 1);
    // Channels v4: one entry with one dmx index (u32 each).
    let mut chan = 1u32.to_le_bytes().to_vec();
    chan.extend_from_slice(&1u32.to_le_bytes());
    chan.extend_from_slice(&0u32.to_le_bytes());
    chan.extend_from_slice(&[1, 0, 0]);
    for _ in 0..2 {
        chan.push(1);
        for v in [0f32, 1.0, 0.0] { chan.extend_from_slice(&v.to_le_bytes()); }
    }
    chan.extend_from_slice(&200f32.to_le_bytes());
    chan.push(0);
    chan.extend_from_slice(&0f32.to_le_bytes());
    chan.push(0);
    chan.extend_from_slice(&0f32.to_le_bytes()); // v4: own section
    assert_eq!(e.dispatch_bin(0x15, &chan), 1);

    e.render(0.0, 16.0);
    assert_eq!(e.dmx_buffer[0], 200);
    // Override on the patched channel and on an unpatched one.
    e.dispatch_bin(0x19, &overrides_packet(&serde_json::json!([[0, 17], [100, 42]])));
    e.render(16.0, 16.0);
    assert_eq!((e.dmx_buffer[0], e.dmx_buffer[100]), (17, 42));
    // Highlight wins over the override; phase follows the wall clock only.
    e.dispatch_bin(0x1A, &highlight_packet(&serde_json::json!({ "halfPeriodMs": 250, "slots": [[0, 255, 0]] })));
    e.set_wall_clock(1_000.0);
    e.render(32.0, 16.0);
    assert_eq!(e.dmx_buffer[0], 255);
    e.set_wall_clock(1_250.0);
    e.render(32.0, 16.0);
    assert_eq!(e.dmx_buffer[0], 0);
    // Clearing restores the rendered value (layers never touch the model).
    e.dispatch_bin(0x19, &[0, 0, 0, 0]);
    e.dispatch_bin(0x1A, &highlight_packet(&serde_json::json!({ "halfPeriodMs": 250, "slots": [] })));
    e.render(48.0, 16.0);
    assert_eq!((e.dmx_buffer[0], e.dmx_buffer[100]), (200, 0));
}
