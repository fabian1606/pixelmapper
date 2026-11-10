//! `EngineCore` against the WASM engine: parity fixtures, tick arithmetic,
//! failure reporting and rebuild.

use std::sync::{Arc, Mutex};

use rs_engine_core::runtime_wasmtime::{RuntimeEvent, WasmtimeRuntime};

use super::fixtures::{self, Step};
use crate::engine::command::EngineCommand;
use crate::engine::core::EngineCore;
use crate::engine::events::{EngineEvent, FailureKind};

/// A core at wall clock 0 whose runtime events are collected.
fn core() -> (EngineCore, Arc<Mutex<Vec<RuntimeEvent>>>) {
    let runtime = WasmtimeRuntime::new().expect("runtime");
    let events: Arc<Mutex<Vec<RuntimeEvent>>> = Arc::default();
    let sink = Arc::clone(&events);
    runtime.set_event_sink(move |e| sink.lock().unwrap().push(e));
    (EngineCore::new(runtime, 0.0), events)
}

/// ADR 0005 D9 / P5 exit criterion: the native host, fed the worker's
/// messages, renders every fixture frame byte for byte like the WASM engine.
#[test]
fn native_host_matches_the_wasm_parity_fixtures() {
    let paths = fixtures::fixture_paths();
    assert!(!paths.is_empty(), "no parity fixtures");
    let mut total = 0;
    for path in paths {
        let fx = fixtures::load(&path);
        let (mut core, runtime_events) = core();
        let mut events = Vec::new();
        let mut now = 0.0;
        for (i, step) in fx.steps.into_iter().enumerate() {
            match step {
                Step::Commands(cmds) => {
                    for cmd in cmds {
                        core.apply(cmd, now, &mut events);
                    }
                }
                Step::Render { time_ms, dmx } => {
                    now = time_ms;
                    let frame = core.tick(now);
                    assert_eq!(frame.elapsed_ms, time_ms, "{}: elapsed", fx.name);
                    if let Some(b) = (0..dmx.len()).find(|&b| frame.dmx.get(b) != dmx.get(b)) {
                        panic!("{}: step {i} (t = {time_ms} ms) differs at DMX byte {b}: native {:?} vs wasm {}", fx.name, frame.dmx.get(b), dmx[b]);
                    }
                    assert_eq!(frame.dmx.len(), dmx.len(), "{}: DMX size", fx.name);
                    total += 1;
                }
            }
        }
        assert!(events.is_empty(), "{}: host failures {events:?}", fx.name);
        let errors: Vec<_> = runtime_events.lock().unwrap().iter().filter(|e| matches!(e, RuntimeEvent::PluginError { .. })).cloned().collect();
        assert!(errors.is_empty(), "{}: plugin errors {errors:?}", fx.name);
    }
    eprintln!("[engine-parity] {total} frames identical to the WASM engine");
}

#[test]
fn tick_uses_the_worker_clock_arithmetic() {
    let (mut core, _) = core();
    let mut events = Vec::new();
    core.apply(EngineCommand::SetBpm(60.0), 1000.0, &mut events);
    core.apply(EngineCommand::SetEpoch(1000.0), 1000.0, &mut events);
    let f = core.tick(3000.0);
    // 2 s at 60 bpm = 2 beats; speed 1.
    assert_eq!(f.elapsed_ms, 2000.0);
    assert_eq!(f.wall_ms, 3000.0);
    assert!((f.clock.beat_time - 2.0).abs() < 1e-4, "beat {}", f.clock.beat_time);
    assert!((f.clock.base_beat - 2.0).abs() < 1e-4);
    assert!((f.clock.speed_time_ms - 2000.0).abs() < 1e-2);
    assert_eq!(f.clock.speed, 1.0);
    assert!(f.signatures.is_none());
    assert_eq!(f.dmx.len(), 512);

    // Signature requests: 3 values per pair (NaN without a layout).
    core.apply(EngineCommand::RequestSignatures { requests: vec![0, 1, 1, 1], generation: 4 }, 3000.0, &mut events);
    let f = core.tick(3016.0);
    assert_eq!(f.signature_generation, 4);
    assert_eq!(f.signatures.as_ref().map(Vec::len), Some(6));
    assert!(events.is_empty());
}

#[test]
fn rejected_packets_are_reported_like_the_worker() {
    let (mut core, _) = core();
    let mut events = Vec::new();
    core.apply(EngineCommand::Dispatch { packet_type: 0x14, data: vec![] }, 0.0, &mut events);
    core.apply(EngineCommand::Dispatch { packet_type: 0x7f, data: vec![1] }, 0.0, &mut events);
    assert_eq!(
        events,
        vec![
            EngineEvent::failed(FailureKind::Dispatch, "Engine received an empty packet 0x14 (packet was never built).", false),
            EngineEvent::failed(FailureKind::Dispatch, "Engine rejected packet 0x7f (format mismatch?).", false),
        ]
    );
}

#[test]
fn rebuild_replays_the_cached_state() {
    // Feed the first fixture up to its last frame, rebuild, and render that frame again.
    let path = fixtures::fixture_paths().into_iter().next().expect("fixture");
    let fx = fixtures::load(&path);
    let (mut core, _) = core();
    let mut events = Vec::new();
    let mut last = None;
    for step in fx.steps {
        match step {
            Step::Commands(cmds) => cmds.into_iter().for_each(|c| core.apply(c, 0.0, &mut events)),
            Step::Render { time_ms, dmx } => last = Some((time_ms, dmx)),
        }
    }
    let (t, _) = last.expect("render step");
    let before = core.tick(t).dmx.clone();
    core.rebuild(t);
    let after = core.tick(t).dmx.clone();
    assert!(before.iter().any(|&b| b != 0), "fixture renders light");
    assert_eq!(before, after, "rebuilt engine renders the same frame");

    // Reset drops the cache: a rebuild then renders an empty engine.
    core.apply(EngineCommand::Reset, t, &mut events);
    core.rebuild(t);
    assert!(core.tick(t).dmx.iter().all(|&b| b == 0));
}
