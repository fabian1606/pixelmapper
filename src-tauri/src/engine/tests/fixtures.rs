//! Access to the P4 golden parity fixtures (`rs-engine/core/tests/fixtures/parity/`),
//! translated into the native host's commands.
//!
//! A fixture is the engine-call sequence of the WASM engine + JS plugin
//! bridge with the DMX of every rendered frame. Its steps map onto the
//! worker's messages one to one: `reset_clock` = `bpm` + `epoch 0`,
//! `plugins` = `plugin-load` per blob + the table of the next modifiers
//! sync, `dispatch` = `dispatch` (0x16 = `modifiers-sync`), and
//! `set_bpm_at` + `render` = one worker tick at wall clock `timeMs`.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::engine::command::{EngineCommand, MODIFIERS_PACKET_TYPE};

/// One step of a fixture in host terms.
pub enum Step {
    /// Commands to apply at the current time.
    Commands(Vec<EngineCommand>),
    /// A tick at wall clock `time_ms` (epoch 0) and the expected final DMX.
    Render { time_ms: f64, dmx: Vec<u8> },
}

/// A parsed fixture.
pub struct Fixture {
    /// Scenario name.
    pub name: String,
    /// Steps in order.
    pub steps: Vec<Step>,
}

/// The fixture directory.
pub fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../rs-engine/core/tests/fixtures/parity")
}

/// Decodes hex.
pub fn hex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex")).collect()
}

/// Every fixture file, sorted.
pub fn fixture_paths() -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = fs::read_dir(fixture_dir())
        .expect("parity fixtures (run `bun run gen:parity`)")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    paths.sort();
    paths
}

/// Plugin wasm of a `sha256:<hex>` hash.
fn plugin_bytes(hash: &str) -> Vec<u8> {
    let path = fixture_dir().join("plugins").join(format!("{}.wasm", hash.trim_start_matches("sha256:")));
    fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// Loads a fixture as host steps.
pub fn load(path: &Path) -> Fixture {
    let json: Value = serde_json::from_str(&fs::read_to_string(path).expect("read fixture")).expect("parse fixture");
    let name = json["name"].as_str().unwrap_or("?").to_string();
    let mut table: Vec<String> = Vec::new();
    let mut steps = Vec::new();
    for step in json["steps"].as_array().expect("steps") {
        let num = |k: &str| step[k].as_f64().unwrap_or_else(|| panic!("{name}: missing {k}"));
        match step["op"].as_str().expect("op") {
            "reset_clock" => steps.push(Step::Commands(vec![EngineCommand::SetBpm(num("bpm")), EngineCommand::SetEpoch(0.0)])),
            // The host records the tempo on every tick (`set_bpm_at(bpm, elapsed)`), like the worker.
            "set_bpm_at" => steps.push(Step::Commands(vec![EngineCommand::SetBpm(num("bpm"))])),
            "plugins" => {
                table = step["table"].as_array().expect("table").iter().map(|h| h.as_str().unwrap().to_string()).collect();
                let loads = table.iter().map(|h| EngineCommand::LoadPlugin { hash: h.clone(), wasm: plugin_bytes(h) }).collect();
                steps.push(Step::Commands(loads));
            }
            "dispatch" => {
                let ty = step["type"].as_u64().expect("type") as u8;
                let data = hex(step["data"].as_str().expect("data"));
                let cmd = if ty == MODIFIERS_PACKET_TYPE {
                    EngineCommand::SyncModifiers { packet: data, plugins: table.clone() }
                } else {
                    EngineCommand::Dispatch { packet_type: ty, data }
                };
                steps.push(Step::Commands(vec![cmd]));
            }
            "render" => steps.push(Step::Render { time_ms: num("timeMs"), dmx: hex(step["dmx"].as_str().expect("dmx")) }),
            other => panic!("{name}: unknown op {other}"),
        }
    }
    Fixture { name, steps }
}
