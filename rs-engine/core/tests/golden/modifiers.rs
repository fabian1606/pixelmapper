// ── Golden scenarios: modifiers ──────────────────
//
// Modifier instances (render step 3, `ModifierInstance` = the decoded content
// of packet 0x16) running real plugins through `WasmtimeRuntime`: the six
// bundled built-ins (`golden/plugins`, default params from
// `plugin-params.json`) and the probe plugin (`golden/probe.wat`) for every
// signature × output mode × blend mode, distributions, view faces, tempo,
// re-syncs and the full pipeline (effects + modifiers + intensity + overrides).
// Plugin table: index 0 = probe, then the built-ins in `plugin-params.json` order.

use std::fs;
use std::sync::{Arc, Mutex};

use rs_engine_core::distribution::{Distribution, Grouping, Mode, Scope};
use rs_engine_core::engine::{EffectEngine, ModifierInstance};
use rs_engine_core::motion::MotionKind;
use rs_engine_core::runtime_wasmtime::{PluginBlob, RuntimeEvent, WasmtimeRuntime};
use rs_engine_core::signatures::Signature;
use rs_engine_core::types::{BlendMode, OutputMode, Playback};
use rs_engine_core::view::ViewFace;
use serde_json::Value;

use super::rig::*;
use crate::{golden_dir, Rec, Scenario};

// ── Plugins ──────────────────────────────────────

/// Table index of the probe plugin.
const PROBE: u32 = 0;

/// A built-in from `plugin-params.json`.
struct Builtin {
    alias: String,
    hash: String,
    signature: Signature,
    output: OutputMode,
    params: Vec<f32>,
}

/// The built-ins in table order (index = position + 1).
fn builtins() -> Vec<Builtin> {
    let text = fs::read_to_string(golden_dir().join("plugin-params.json")).expect("plugin-params.json");
    let json: Value = serde_json::from_str(&text).expect("plugin-params json");
    json["plugins"]
        .as_array()
        .expect("plugins")
        .iter()
        .map(|p| Builtin {
            alias: p["alias"].as_str().unwrap().to_string(),
            hash: p["hash"].as_str().unwrap().to_string(),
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
        })
        .collect()
}

/// Table index and data of the built-in `@pixelmapper/<name>`.
fn builtin(name: &str) -> (u32, Builtin) {
    let all = builtins();
    let i = all.iter().position(|b| b.alias == format!("@pixelmapper/{name}")).unwrap_or_else(|| panic!("no built-in {name}"));
    (i as u32 + 1, all.into_iter().nth(i).unwrap())
}

/// Plugin errors seen by the runtime of the current scenario.
type Errors = Arc<Mutex<Vec<String>>>;

/// Mixed rig on a wasmtime runtime with the full plugin table and own
/// playing values (salt `salt`), so scale outputs see changing bases.
fn rig_engine(salt: u32, bpm: f32) -> (EffectEngine, Errors) {
    let runtime = WasmtimeRuntime::new().expect("wasmtime runtime");
    let errors: Errors = Arc::default();
    let sink = errors.clone();
    runtime.set_event_sink(move |e| {
        if let RuntimeEvent::PluginError { .. } = e {
            sink.lock().unwrap().push(format!("{e:?}"));
        }
    });
    let mut blobs = vec![PluginBlob { hash: "golden-probe".into(), wasm: fs::read(golden_dir().join("probe.wasm")).expect("probe.wasm") }];
    for b in builtins() {
        let hex = b.hash.trim_start_matches("sha256:");
        let wasm = fs::read(golden_dir().join("plugins").join(format!("{hex}.wasm"))).expect("built-in wasm copy");
        blobs.push(PluginBlob { hash: b.hash, wasm });
    }
    runtime.sync_plugins(&blobs);
    let mut e = engine_on(mixed_rig(), Box::new(runtime), bpm);
    let dmx = all_dmx(&mixed_rig());
    e.sync_channels(per_channel(&dmx, |d| playing(&[own(d, salt), own(d, salt + 1), own(d, salt + 2)], beats(0.5), beats(0.25))));
    (e, errors)
}

/// Fails the scenario on plugin errors or disabled instances.
fn assert_healthy(e: &EffectEngine, errors: &Errors) {
    let errs = errors.lock().unwrap();
    assert!(errs.is_empty(), "plugin errors: {errs:?}");
    assert!(e.instances.iter().all(|i| !i.disabled), "a modifier instance was disabled");
}

/// Probe instance (params p0 offset, p1 scale, p2 bias; bipolar range for bipolar output).
fn probe(key: u32, signature: Signature, output: OutputMode, blend: BlendMode) -> ModifierInstance {
    let params = if output == OutputMode::Bipolar { vec![0.1, 2.0, -1.0] } else { vec![0.1, 1.0, 0.0] };
    instance(key, PROBE, signature, output, blend, params)
}

// ── Scenario bodies ──────────────────────────────

/// One built-in with defaults; at 3 s radial distribution, time speed, strength 0.6.
fn run_builtin(r: &mut Rec, name: &str) {
    let (index, b) = builtin(name);
    let (mut e, errors) = rig_engine(100, 120.0);
    let blend = if b.output == OutputMode::Absolute { BlendMode::Override } else { BlendMode::Multiply };
    let mut m = instance(0xB000 + index, index, b.signature, b.output, blend, b.params.clone());
    if b.signature == Signature::Scalar {
        m.channel_types = vec![DIMMER, RED, GREEN, BLUE, WHITE];
    }
    e.sync_modifiers(vec![m.clone()]);
    r.sweep(&mut e, 0.0, 3000.0, 16.0, 48);
    m.distribution = Distribution { mode: Mode::Radial, origin: (0.5, 0.5), end: (0.9, 0.5), ..Default::default() };
    m.speed = millis(1500.0);
    m.strength = 0.6;
    e.sync_modifiers(vec![m]);
    r.sweep(&mut e, 3000.0, 5000.0, 16.0, 48);
    assert_healthy(&e, &errors);
}

/// Six probe instances of one signature / output: one per blend mode on its
/// own fixtures (override first), then one unmasked add on top.
fn run_probe_matrix(r: &mut Rec, signature: Signature, output: OutputMode) {
    let (mut e, errors) = rig_engine(110, 120.0);
    let blends = [BlendMode::Override, BlendMode::Add, BlendMode::Multiply, BlendMode::Max, BlendMode::Min];
    let masks: [&[usize]; 5] = [&[0, 5], &[1, 6], &[2, 4], &[3, 7], &[4, 0]];
    let mut list: Vec<ModifierInstance> = blends
        .iter()
        .zip(masks)
        .enumerate()
        .map(|(i, (&b, m))| {
            let mut inst = probe(0xC000 + i as u32, signature, output, b);
            inst.fixture_mask = mask(MIXED_FIXTURES, m);
            inst.strength = 0.55 + 0.1 * i as f32;
            inst.speed = if i % 2 == 0 { beats(1.0 + i as f32) } else { millis(700.0 + 100.0 * i as f32) };
            inst
        })
        .collect();
    let mut top = probe(0xC0FF, signature, output, BlendMode::Add);
    top.strength = 0.3;
    list.push(top);
    e.sync_modifiers(list);
    r.sweep(&mut e, 0.0, 2000.0, 16.0, 50);
    assert_healthy(&e, &errors);
}

/// Distribution variants of one probe instance, re-synced under the same key.
fn distributions() -> Vec<Distribution> {
    let base = Distribution { origin: (0.2, 0.3), end: (0.8, 0.6), ..Default::default() };
    let ranks = vec![2, 0, 1, -1, 3, 1, 0, 2];
    vec![
        Distribution { mode: Mode::None, ..base.clone() },
        Distribution { mode: Mode::Linear, reverse: true, ..base.clone() },
        Distribution { mode: Mode::Radial, ..base.clone() },
        Distribution { mode: Mode::Conical, ..base.clone() },
        Distribution { mode: Mode::Mirror, ..base.clone() },
        Distribution { mode: Mode::Order, ranks: ranks.clone(), rank_count: 4, ..base.clone() },
        Distribution { mode: Mode::Linear, grouping: Grouping::EveryN, grouping_n: 3, ..base.clone() },
        Distribution { mode: Mode::Radial, grouping: Grouping::Sections, grouping_n: 4, ..base.clone() },
        Distribution { mode: Mode::Order, ranks: ranks.clone(), rank_count: 4, grouping: Grouping::Random, grouping_n: 2, grouping_seed: 1234, ..base.clone() },
        Distribution { scope: Scope::Within, mode: Mode::None, ..base.clone() },
        Distribution { scope: Scope::Within, mode: Mode::Order, within_order: true, ranks: ranks.clone(), rank_count: 4, ..base.clone() },
        Distribution { scope: Scope::Within, grouping: Grouping::Sections, grouping_n: 3, reverse: true, ..base.clone() },
        Distribution { scope: Scope::Within, grouping: Grouping::Random, grouping_n: 4, grouping_seed: 99, ..base },
    ]
}

pub fn scenarios() -> Vec<Scenario> {
    vec![
        Scenario { name: "builtin-waveform", description: "waveform defaults on intensity channels (multiply); at 3 s radial, 1500 ms speed, strength 0.6", run: |r: &mut Rec| run_builtin(r, "waveform") },
        Scenario { name: "builtin-noise", description: "noise defaults on intensity channels (multiply); at 3 s radial, 1500 ms speed, strength 0.6", run: |r: &mut Rec| run_builtin(r, "noise") },
        Scenario { name: "builtin-sequencer", description: "sequencer defaults on intensity channels (multiply); at 3 s radial, 1500 ms speed, strength 0.6", run: |r: &mut Rec| run_builtin(r, "sequencer") },
        Scenario { name: "builtin-mirror-runner", description: "mirror-runner defaults on intensity channels (multiply); at 3 s radial, 1500 ms speed, strength 0.6", run: |r: &mut Rec| run_builtin(r, "mirror-runner") },
        Scenario { name: "builtin-color-adjust", description: "color-adjust defaults on every color head (override); at 3 s radial, 1500 ms speed, strength 0.6", run: |r: &mut Rec| run_builtin(r, "color-adjust") },
        Scenario { name: "builtin-corner-wave", description: "corner-wave defaults on every color head (override); at 3 s radial, 1500 ms speed, strength 0.6", run: |r: &mut Rec| run_builtin(r, "corner-wave") },
        Scenario {
            name: "builtin-stack",
            description: "all six built-ins stacked at 128 bpm with mixed blend modes, strengths, fixture masks and channel types",
            run: |r: &mut Rec| {
                let (mut e, errors) = rig_engine(120, 128.0);
                let blends = [BlendMode::Add, BlendMode::Multiply, BlendMode::Max, BlendMode::Min, BlendMode::Override, BlendMode::Add];
                let list = builtins()
                    .into_iter()
                    .enumerate()
                    .map(|(i, b)| {
                        let mut m = instance(0xD000 + i as u32, i as u32 + 1, b.signature, b.output, blends[i], b.params);
                        m.strength = 0.5 + 0.08 * i as f32;
                        if i % 2 == 1 {
                            m.fixture_mask = mask(MIXED_FIXTURES, &[0, 1, 2, 4, 6]);
                        }
                        if m.signature == Signature::Scalar {
                            m.channel_types = if i % 2 == 0 { vec![DIMMER] } else { vec![] };
                        }
                        m
                    })
                    .collect();
                e.sync_modifiers(list);
                r.sweep(&mut e, 0.0, 3000.0, 16.0, 54);
                assert_healthy(&e, &errors);
            },
        },
        Scenario { name: "probe-scalar-bipolar", description: "probe, scalar: one instance per blend mode on own fixtures + an unmasked add", run: |r: &mut Rec| run_probe_matrix(r, Signature::Scalar, OutputMode::Bipolar) },
        Scenario { name: "probe-scalar-absolute", description: "probe, scalar: one instance per blend mode on own fixtures + an unmasked add", run: |r: &mut Rec| run_probe_matrix(r, Signature::Scalar, OutputMode::Absolute) },
        Scenario { name: "probe-scalar-scale", description: "probe, scalar: one instance per blend mode on own fixtures + an unmasked add", run: |r: &mut Rec| run_probe_matrix(r, Signature::Scalar, OutputMode::Scale) },
        Scenario { name: "probe-rgb-bipolar", description: "probe, rgb (RGB, RGBW, RGBA, CMY heads): one instance per blend mode + an unmasked add", run: |r: &mut Rec| run_probe_matrix(r, Signature::Rgb, OutputMode::Bipolar) },
        Scenario { name: "probe-rgb-absolute", description: "probe, rgb (RGB, RGBW, RGBA, CMY heads): one instance per blend mode + an unmasked add", run: |r: &mut Rec| run_probe_matrix(r, Signature::Rgb, OutputMode::Absolute) },
        Scenario { name: "probe-rgb-scale", description: "probe, rgb (RGB, RGBW, RGBA, CMY heads): one instance per blend mode + an unmasked add", run: |r: &mut Rec| run_probe_matrix(r, Signature::Rgb, OutputMode::Scale) },
        Scenario { name: "probe-pantilt-bipolar", description: "probe, panTilt (16-bit and 8-bit heads): one instance per blend mode + an unmasked add", run: |r: &mut Rec| run_probe_matrix(r, Signature::PanTilt, OutputMode::Bipolar) },
        Scenario { name: "probe-pantilt-absolute", description: "probe, panTilt (16-bit and 8-bit heads): one instance per blend mode + an unmasked add", run: |r: &mut Rec| run_probe_matrix(r, Signature::PanTilt, OutputMode::Absolute) },
        Scenario { name: "probe-pantilt-scale", description: "probe, panTilt (16-bit and 8-bit heads): one instance per blend mode + an unmasked add", run: |r: &mut Rec| run_probe_matrix(r, Signature::PanTilt, OutputMode::Scale) },
        Scenario {
            name: "probe-distributions",
            description: "one scalar probe on red + dimmer channels re-synced through every distribution mode, scope, grouping and reverse (3 frames each)",
            run: |r: &mut Rec| {
                let (mut e, errors) = rig_engine(130, 120.0);
                let mut t = 0.0;
                for d in distributions() {
                    let mut m = probe(0xE000, Signature::Scalar, OutputMode::Absolute, BlendMode::Override);
                    m.channel_types = vec![RED, DIMMER];
                    m.distribution = d;
                    e.sync_modifiers(vec![m]);
                    r.at(&mut e, &[t, t + 120.0, t + 333.0]);
                    t += 400.0;
                }
                let mut m = probe(0xE001, Signature::Rgb, OutputMode::Absolute, BlendMode::Override);
                m.distribution = Distribution { scope: Scope::Within, grouping: Grouping::EveryN, grouping_n: 2, ..Default::default() };
                e.sync_modifiers(vec![m]);
                r.at(&mut e, &[t, t + 200.0]);
                assert_healthy(&e, &errors);
            },
        },
        Scenario {
            name: "probe-view-faces",
            description: "probes computing in the bottom, front, back, left and right faces (positions, room, handles); scalar and rgb",
            run: |r: &mut Rec| {
                let (mut e, errors) = rig_engine(140, 120.0);
                let faces = [ViewFace::Bottom, ViewFace::Front, ViewFace::Back, ViewFace::Left, ViewFace::Right];
                let list = faces
                    .iter()
                    .enumerate()
                    .map(|(i, &f)| {
                        let sig = if i % 2 == 0 { Signature::Rgb } else { Signature::Scalar };
                        let mut m = probe(0xF000 + i as u32, sig, OutputMode::Absolute, BlendMode::Add);
                        m.view = f;
                        m.strength = 0.4;
                        m.distribution = Distribution { mode: Mode::Radial, origin: (0.5, -0.4), end: (0.9, -0.1), ..Default::default() };
                        m
                    })
                    .collect();
                e.sync_modifiers(list);
                r.sweep(&mut e, 0.0, 1500.0, 16.0, 57);
                assert_healthy(&e, &errors);
            },
        },
        Scenario {
            name: "probe-tempo",
            description: "beat-speed and time-speed probes through a bpm change, a x2 and a x0.5 speed request",
            run: |r: &mut Rec| {
                let (mut e, errors) = rig_engine(150, 120.0);
                let mut a = probe(0xF100, Signature::Scalar, OutputMode::Bipolar, BlendMode::Add);
                a.speed = beats(1.0);
                let mut b = probe(0xF101, Signature::Rgb, OutputMode::Absolute, BlendMode::Max);
                b.speed = millis(900.0);
                e.sync_modifiers(vec![a, b]);
                r.sweep(&mut e, 0.0, 1000.0, 16.0, 36);
                e.set_bpm_at(100.0, 1000.0);
                r.sweep(&mut e, 1000.0, 2000.0, 16.0, 36);
                e.request_speed(2.0, 2000.0);
                r.sweep(&mut e, 2000.0, 3000.0, 16.0, 36);
                e.request_speed(0.5, 3000.0);
                r.sweep(&mut e, 3000.0, 4500.0, 16.0, 36);
                assert_healthy(&e, &errors);
            },
        },
        Scenario {
            name: "resync-and-pipeline",
            description: "effect + probe + noise + color-adjust + intensity + overrides; then probe params change, the noise key switches to waveform, color-adjust is removed",
            run: |r: &mut Rec| {
                let (mut e, errors) = rig_engine(160, 120.0);
                let (noise_i, noise) = builtin("noise");
                let (wave_i, wave) = builtin("waveform");
                let (color_i, color) = builtin("color-adjust");
                let t = timing(beats(2.0), Playback::Loop, 0.0);
                e.sync_effects(vec![effect(9, t, t, vec![segment(MotionKind::Travel, (0.0, 0.0), (1.0, 1.0), 0.0)], vec![])]);
                let p = probe(0xA001, Signature::Scalar, OutputMode::Scale, BlendMode::Multiply);
                let mut n = instance(0xA002, noise_i, noise.signature, noise.output, BlendMode::Multiply, noise.params);
                n.channel_types = vec![DIMMER];
                let c = instance(0xA003, color_i, color.signature, color.output, BlendMode::Override, color.params);
                e.sync_modifiers(vec![p.clone(), n, c]);
                let dmx = all_dmx(&mixed_rig());
                e.set_intensity(dmx.iter().map(|&d| (d, if d % 3 == 0 { 0.6 } else { 1.0 })).collect());
                e.output.set_overrides(vec![(3, 200), (101, 0)]);
                r.sweep(&mut e, 0.0, 1500.0, 16.0, 36);
                let mut p2 = p;
                p2.params = vec![0.6, 0.8, 0.1];
                let mut w = instance(0xA002, wave_i, wave.signature, wave.output, BlendMode::Add, wave.params);
                w.channel_types = vec![DIMMER, BLUE];
                e.sync_modifiers(vec![w, p2]);
                r.sweep(&mut e, 1500.0, 3000.0, 16.0, 36);
                assert_healthy(&e, &errors);
            },
        },
    ]
}
