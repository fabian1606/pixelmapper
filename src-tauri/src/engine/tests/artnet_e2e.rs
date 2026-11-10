//! Art-Net end to end without hardware (ADR 0005 P5 exit criterion):
//! engine thread → native Art-Net sink → in-process bridge core → real
//! `PixelmapperNetBackend` over UDP → simulated node (`pmnet sim`).
//!
//! No JavaScript is involved at all. The node must receive ArtDmx at its
//! RefreshRate (44 Hz) — also while a "busy UI" floods the command layer
//! with packets — and the data must be the engine's frame.

use std::net::UdpSocket;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use pixelmapper_net::rdm::Uid;
use pixelmapper_net::sim::{SimConfig, SimFixture, SimNode};
use pmnet_bridge::backend::pixelmapper_net::{BackendConfig, PixelmapperNetBackend};
use pmnet_bridge::backend::NetBackend;
use pmnet_bridge::bridge::{Bridge, BridgeConfig};
use serde_json::{json, Value};

use super::fixtures::{self, Step};
use crate::engine::command::EngineCommand;
use crate::engine::runner::{EngineHandle, RunnerConfig};
use crate::engine::sinks::artnet_link::BridgeLink;
use crate::engine::sinks::SinkAssignment;
use crate::engine::ui::RecordingChannel;

/// Measures ArtDmx per second on `port` of `sim` over `window` by following
/// the ArtDmx sequence number (1–255, increments per packet).
fn measure_fps(sim: &SimNode, port: u8, window: Duration) -> f64 {
    let seq = |s: &SimNode| s.last_dmx(port).map(|d| d.sequence);
    let start = Instant::now();
    let mut last = seq(sim);
    let mut packets = 0u64;
    while start.elapsed() < window {
        std::thread::sleep(Duration::from_millis(2));
        let now = seq(sim);
        if let (Some(a), Some(b)) = (last, now) {
            // Wrapping 1..=255 (0 = sequencing off).
            packets += u64::from((u16::from(b) + 255 - u16::from(a)) % 255);
        }
        last = now;
    }
    packets as f64 / start.elapsed().as_secs_f64()
}

/// Waits until `f` returns `Some` (`secs`).
fn wait_for<T>(secs: u64, what: &str, f: impl Fn() -> Option<T>) -> T {
    let end = Instant::now() + Duration::from_secs(secs);
    loop {
        if let Some(v) = f() {
            return v;
        }
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn native_artnet_sink_drives_a_simulated_node_at_its_refresh_rate() {
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();

    // Simulated node on localhost and the real backend polling it.
    let free = UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let sim = rt.block_on(SimNode::start(SimConfig { bind: free, ..SimConfig::default() })).expect("simulator");
    sim.add_responder(1, Box::new(SimFixture::default_par(Uid::new(0x7FF1, 0x0000_2001))));
    let (backend, bridge) = rt.block_on(async {
        let mut cfg = BackendConfig::local(vec![free]);
        cfg.controller.poll_interval = Duration::from_millis(300);
        let backend = Arc::new(PixelmapperNetBackend::start(cfg).await);
        let bridge = Bridge::new(backend.clone(), BridgeConfig::default());
        (backend, bridge)
    });
    let node_id: String = wait_for(10, "node discovery", || {
        let node = backend.snapshot().nodes.into_iter().next()?;
        serde_json::to_value(&node.node_id).ok()?.as_str().map(str::to_string)
    });

    // The engine with a fixture show (layout, channels, modifiers) and an Art-Net sink: universe 1 → port 1.
    let link = Arc::new(BridgeLink::with_bridge(rt.handle().clone(), bridge.clone()));
    let engine = EngineHandle::spawn(RunnerConfig { artnet: Some(link), ..RunnerConfig::default() }).expect("engine");
    let ui = Arc::new(RecordingChannel::default());
    engine.send(EngineCommand::Subscribe(ui.clone())).unwrap();
    let fx = fixtures::load(&fixtures::fixture_paths()[0]);
    let mut layout = None;
    for step in fx.steps {
        if let Step::Commands(cmds) = step {
            for c in cmds {
                match c {
                    // Compiled off the engine thread, as `engine_load_plugin` does.
                    EngineCommand::LoadPlugin { hash, wasm } => engine.load_plugin(hash, wasm).unwrap(),
                    c => {
                        if let EngineCommand::Dispatch { packet_type: 0x14, data } = &c {
                            layout = Some(data.clone());
                        }
                        engine.send(c).unwrap();
                    }
                }
            }
        }
    }
    let spec = json!({"kind": "artnet", "bridge": {"transport": "in-process"}, "sync": true,
        "routes": [{"universe": 1, "target": {"nodeId": node_id, "portAddress": 1}}]});
    engine.send(EngineCommand::SetSinks(vec![SinkAssignment { connector_id: "node-1".into(), spec }])).unwrap();

    // DMX arrives and is the engine's (non-black) output.
    let first = wait_for(10, "ArtDmx at the node", || sim.last_dmx(1).filter(|d| d.data.iter().any(|&b| b != 0)));
    assert_eq!(first.data.len(), 512);

    let idle_fps = measure_fps(&sim, 1, Duration::from_secs(3));

    // "Busy UI": threads flooding the command layer (layout re-dispatch + tempo), as a stalled
    // main thread that suddenly flushes would. Output must not care.
    let stop = Arc::new(AtomicBool::new(false));
    let layout = layout.expect("fixture has a layout packet");
    let hammers: Vec<_> = (0..2)
        .map(|_| {
            let (tx, stop, layout) = (engine.sender(), stop.clone(), layout.clone());
            std::thread::spawn(move || {
                let mut n = 0u64;
                while !stop.load(Ordering::SeqCst) {
                    // Bursts like a main thread that was blocked and flushes at once.
                    for _ in 0..20 {
                        let _ = tx.send(EngineCommand::Dispatch { packet_type: 0x14, data: layout.clone() });
                    }
                    let _ = tx.send(EngineCommand::SetBpm(120.0));
                    n += 21;
                    std::thread::sleep(Duration::from_millis(2));
                }
                n
            })
        })
        .collect();
    let busy_fps = measure_fps(&sim, 1, Duration::from_secs(3));
    stop.store(true, Ordering::SeqCst);
    let flood: u64 = hammers.into_iter().map(|h| h.join().unwrap()).sum();
    let timing = engine.timing();

    // Stats event of the sink (≈ engine rate handed to the bridge, before its 44 Hz limit).
    let stats: Vec<Value> = ui.events.lock().unwrap().iter().map(|j| serde_json::from_str::<Value>(j).unwrap()).filter(|e| e["type"] == "sink.stats").collect();
    let errors: Vec<String> = ui.events.lock().unwrap().iter().filter(|j| j.contains("sink.error") || j.contains("engine.failed")).cloned().collect();
    eprintln!(
        "[artnet-e2e] node fps idle {idle_fps:.1}, busy {busy_fps:.1} ({flood} commands flooded); engine frame interval p50 {:.2} ms p99 {:.2} ms max {:.2} ms; last sink.stats {}",
        timing.p50_ms,
        timing.p99_ms,
        timing.max_ms,
        stats.last().map(Value::to_string).unwrap_or_default()
    );
    assert!(errors.is_empty(), "errors: {errors:?}");
    assert!((40.0..=46.0).contains(&idle_fps), "idle ArtDmx rate {idle_fps:.1}/s, expected the node's 44 Hz");
    assert!((40.0..=46.0).contains(&busy_fps), "busy ArtDmx rate {busy_fps:.1}/s, expected the node's 44 Hz");
    let s = stats.last().expect("sink.stats event");
    assert_eq!(s["connectorId"], "node-1");
    assert!(s["fps"].as_f64().unwrap() > 55.0, "frames handed to the bridge: {s}");

    // Removing the sink ends the session: the node stops getting fresh frames (no orphaned 1 s refresh).
    engine.send(EngineCommand::SetSinks(vec![])).unwrap();
    // The command queue may still hold the tail of the flood: wait for the removal to apply.
    let removed_at = Instant::now();
    let stats_count = || ui.events.lock().unwrap().iter().filter(|j| j.contains("sink.stats")).count();
    wait_for(20, "the sink removal", || {
        // No new sink.stats for 1.5 s = the sink is gone.
        let n = stats_count();
        std::thread::sleep(Duration::from_millis(1500));
        (stats_count() == n).then_some(())
    });
    eprintln!("[artnet-e2e] sink removal applied after {:.2} s (queued flood tail)", removed_at.elapsed().as_secs_f64());
    let after = measure_fps(&sim, 1, Duration::from_millis(2500));
    assert!(after < 0.5, "ArtDmx after the sink was removed: {after:.2}/s");

    engine.shutdown();
    backend.shutdown();
    sim.shutdown();
}
