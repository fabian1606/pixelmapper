// ── Real plugins at scale (wasmtime) ─────────────
//
// The six bundled built-ins (default params from the golden
// `plugin-params.json`) and the golden probe plugin (`probe.wat`) as
// modifier instances over the scale layouts (`scale.rs`), running through
// `WasmtimeRuntime`. Shared by `tests/threads.rs`,
// `examples/render_bench.rs` and `examples/render_bench_digest.rs`; include
// next to `scale.rs` (`#[path = "support/plugins.rs"] mod plugins;`).
// Needs the `native-runtime` feature.

#![allow(dead_code)]

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rs_engine_core::engine::ModifierInstance;
use rs_engine_core::runtime_wasmtime::{PluginBlob, RuntimeConfig, RuntimeEvent, WasmtimeRuntime};
use rs_engine_core::signatures::Signature;
use rs_engine_core::types::{BlendMode, OutputMode};
use serde_json::Value;

use super::scale;

/// Table index of the probe plugin (the built-ins follow from 1).
pub const PROBE: u32 = 0;

/// A plugin of the table: name, signature, output and default params.
#[derive(Debug, Clone)]
pub struct Plugin {
    /// `probe` or the built-in's name (`waveform`, `color-adjust`, …).
    pub name: String,
    /// Table index.
    pub index: u32,
    pub signature: Signature,
    pub output: OutputMode,
    pub params: Vec<f32>,
}

/// Golden fixture directory (`tests/fixtures/golden`).
fn golden_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("golden")
}

/// Plugin table (probe first, then the built-ins in `plugin-params.json`
/// order) and the blobs to load.
pub fn table() -> (Vec<Plugin>, Vec<PluginBlob>) {
    let dir = golden_dir();
    let probe = std::fs::read(dir.join("probe.wasm")).expect("probe.wasm");
    let mut plugins = vec![Plugin { name: "probe".into(), index: PROBE, signature: Signature::Scalar, output: OutputMode::Scale, params: vec![0.1, 1.0, 0.0] }];
    let mut blobs = vec![PluginBlob { hash: "golden-probe".into(), wasm: probe }];
    let text = std::fs::read_to_string(dir.join("plugin-params.json")).expect("plugin-params.json");
    let json: Value = serde_json::from_str(&text).expect("plugin-params json");
    for (k, p) in json["plugins"].as_array().expect("plugins").iter().enumerate() {
        let hash = p["hash"].as_str().unwrap().to_string();
        let hex = hash.trim_start_matches("sha256:");
        // `PM_PLUGIN_DIR=<dir>`: `<dir>/<name>.wasm` instead of the golden copy
        // (benchmarks of other toolchain builds; outputs must not change).
        let name = p["alias"].as_str().unwrap().trim_start_matches("@pixelmapper/");
        let variant = std::env::var_os("PM_PLUGIN_DIR").map(|d| PathBuf::from(d).join(format!("{name}.wasm"))).filter(|p| p.exists());
        let wasm = std::fs::read(variant.unwrap_or_else(|| dir.join("plugins").join(format!("{hex}.wasm")))).expect("built-in wasm copy");
        plugins.push(Plugin {
            name: p["alias"].as_str().unwrap().trim_start_matches("@pixelmapper/").to_string(),
            index: k as u32 + 1,
            signature: match p["signature"].as_str().unwrap() {
                "rgb" => Signature::Rgb,
                "panTilt" => Signature::PanTilt,
                _ => Signature::Scalar,
            },
            output: match p["output"].as_str().unwrap() {
                "absolute" => OutputMode::Absolute,
                "scale" => OutputMode::Scale,
                _ => OutputMode::Bipolar,
            },
            params: p["params"].as_array().unwrap().iter().map(|v| v.as_f64().unwrap() as f32).collect(),
        });
        blobs.push(PluginBlob { hash, wasm });
    }
    (plugins, blobs)
}

/// The plugin named `name` of `plugins`.
pub fn find<'a>(plugins: &'a [Plugin], name: &str) -> &'a Plugin {
    plugins.iter().find(|p| p.name == name).unwrap_or_else(|| panic!("no plugin {name}"))
}

/// Runtime events of a run.
pub type Events = Arc<Mutex<Vec<RuntimeEvent>>>;

/// A runtime with `config` and the whole table loaded; events are recorded.
pub fn runtime_with(config: RuntimeConfig, blobs: &[PluginBlob]) -> (WasmtimeRuntime, Events) {
    let runtime = WasmtimeRuntime::with_config(config).expect("wasmtime runtime");
    let events: Events = Arc::default();
    let sink = events.clone();
    runtime.set_event_sink(move |e| sink.lock().unwrap().push(e));
    runtime.sync_plugins(blobs);
    (runtime, events)
}

/// A runtime with the default config and the whole table loaded.
pub fn runtime(blobs: &[PluginBlob]) -> (WasmtimeRuntime, Events) {
    runtime_with(RuntimeConfig::default(), blobs)
}

/// An instance of `p` under `key` on every fixture and channel type (the
/// scale modifier's linear distribution and 4-beat cycle); absolute outputs
/// override, the others multiply.
pub fn instance(key: u32, p: &Plugin) -> ModifierInstance {
    let mut m = scale::modifier(key, p.signature);
    m.plugin = p.index;
    m.output = p.output;
    m.blend = if p.output == OutputMode::Absolute { BlendMode::Override } else { BlendMode::Multiply };
    m.params = p.params.clone();
    m
}
