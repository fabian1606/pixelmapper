// ── WASM ↔ native parity (ADR 0005 D9) ───────────
//
// Replays the golden fixtures in `tests/fixtures/parity/` through the native
// engine with `WasmtimeRuntime` and compares every rendered DMX frame byte
// for byte with the output of the WASM engine + JS plugin bridge that
// produced them (`app/utils/engine/parity-fixtures.test.ts`; regenerate
// with `bun run gen:parity`).
//
// Run: `cargo test --features native-runtime` (from rs-engine/).

#![cfg(all(feature = "native-runtime", not(target_arch = "wasm32")))]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rs_engine_core::engine::EffectEngine;
use rs_engine_core::runtime_wasmtime::{PluginBlob, RuntimeEvent, WasmtimeRuntime};
use serde_json::Value;

/// Fixture directory.
fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/parity")
}

/// Decodes lowercase/uppercase hex.
fn hex(s: &str) -> Vec<u8> {
    assert!(s.len() % 2 == 0, "odd hex length");
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex")).collect()
}

/// Plugin blob of a `sha256:<hex>` hash from `fixtures/parity/plugins/`.
fn blob(hash: &str) -> PluginBlob {
    let hex_part = hash.strip_prefix("sha256:").unwrap_or(hash);
    let path = fixture_dir().join("plugins").join(format!("{hex_part}.wasm"));
    PluginBlob { hash: hash.to_string(), wasm: fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display())) }
}

/// f32 field of a step.
fn f(step: &Value, key: &str) -> f32 {
    step[key].as_f64().unwrap_or_else(|| panic!("missing {key} in {step}")) as f32
}

/// Replays one scenario; returns (render frames compared, plugins used).
fn replay(path: &Path) -> (usize, Vec<String>) {
    let json: Value = serde_json::from_str(&fs::read_to_string(path).expect("read fixture")).expect("parse fixture");
    let name = json["name"].as_str().unwrap_or("?").to_string();
    let runtime = WasmtimeRuntime::new().expect("runtime");
    let events: Arc<Mutex<Vec<RuntimeEvent>>> = Arc::default();
    let sink = events.clone();
    runtime.set_event_sink(move |e| sink.lock().unwrap().push(e));
    let mut engine = EffectEngine::with_runtime(Box::new(runtime.clone()));
    let (mut frames, mut used) = (0usize, Vec::new());

    for (i, step) in json["steps"].as_array().expect("steps").iter().enumerate() {
        match step["op"].as_str().expect("op") {
            "reset_clock" => engine.reset_clock(f(step, "bpm")),
            "set_bpm_at" => engine.set_bpm_at(f(step, "bpm"), f(step, "atMs")),
            "plugins" => {
                let table: Vec<String> =
                    step["table"].as_array().expect("table").iter().map(|h| h.as_str().unwrap().to_string()).collect();
                let blobs: Vec<PluginBlob> = table.iter().map(|h| blob(h)).collect();
                runtime.sync_plugins(&blobs);
                for h in table {
                    if !used.contains(&h) {
                        used.push(h);
                    }
                }
            }
            "dispatch" => {
                let ty = step["type"].as_u64().expect("type") as u8;
                let r = engine.dispatch_bin(ty, &hex(step["data"].as_str().expect("data")));
                assert!(r >= 0, "{name}: step {i}: dispatch 0x{ty:x} rejected ({r})");
            }
            "render" => {
                engine.render(f(step, "timeMs"), f(step, "deltaMs"));
                let expected = hex(step["dmx"].as_str().expect("dmx"));
                assert_eq!(engine.dmx_buffer.len(), expected.len(), "{name}: step {i}: DMX size");
                if let Some(b) = (0..expected.len()).find(|&b| engine.dmx_buffer[b] != expected[b]) {
                    panic!(
                        "{name}: render step {i} (t = {} ms) differs at DMX byte {b}: native {} vs wasm {}",
                        f(step, "timeMs"),
                        engine.dmx_buffer[b],
                        expected[b]
                    );
                }
                frames += 1;
            }
            other => panic!("{name}: unknown op {other}"),
        }
    }
    let events = events.lock().unwrap();
    let errors: Vec<_> = events.iter().filter(|e| matches!(e, RuntimeEvent::PluginError { .. })).collect();
    assert!(errors.is_empty(), "{name}: plugin errors: {errors:?}");
    (frames, used)
}

#[test]
fn native_output_matches_wasm_for_every_fixture() {
    let mut paths: Vec<PathBuf> = fs::read_dir(fixture_dir())
        .expect("fixture dir (run `bun run gen:parity`)")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    paths.sort();
    assert!(!paths.is_empty(), "no parity fixtures (run `bun run gen:parity`)");

    let mut all_plugins: Vec<String> = Vec::new();
    for path in &paths {
        let (frames, used) = replay(path);
        assert!(frames > 0, "{}: no render steps", path.display());
        all_plugins.extend(used);
    }
    all_plugins.sort();
    all_plugins.dedup();

    // Every bundled plugin shipped with the fixtures must be exercised.
    let shipped = fs::read_dir(fixture_dir().join("plugins")).expect("plugins dir").count();
    assert_eq!(all_plugins.len(), shipped, "fixtures do not cover every shipped plugin");
}
