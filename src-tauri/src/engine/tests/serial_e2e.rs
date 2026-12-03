//! `serial-esp` end to end without hardware (ADR 0005 P6 exit criterion):
//! engine thread → native `serial-esp` sink → port writer thread → the
//! connector's open port (a pty registered in `SerialPorts`, like
//! `serial_tests.rs`) → the other pty end playing the ESP, which decodes the
//! framed packets.
//!
//! No JavaScript is involved. The "ESP" must get DMX frames at the engine
//! rate while the UI is idle and while it floods both the engine (packets)
//! and the port itself (the connector's own writes such as version
//! requests), and every byte must belong to a well-formed packet.

#![cfg(unix)]

use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use serialport::{SerialPort, TTYPort};

use super::fixtures::{self, Step};
use crate::engine::command::EngineCommand;
use crate::engine::runner::{EngineHandle, RunnerConfig};
use crate::engine::sinks::esp_protocol::{TYPE_DMX_FRAME, TYPE_UNIVERSE_MAP};
use crate::engine::sinks::SinkAssignment;
use crate::engine::ui::RecordingChannel;
use crate::serial::{port_token, SerialPorts};

/// `TYPE_VERSION_REQ` (the connector's own traffic in this test).
const TYPE_VERSION_REQ: u8 = 0x11;

/// What the simulated ESP decoded so far.
#[derive(Default)]
struct Decoded {
    dmx_frames: AtomicU64,
    maps: AtomicU64,
    version_requests: AtomicU64,
    /// Bytes outside a well-formed packet (interleaving would show up here).
    garbage: AtomicU64,
    /// Last DMX frame (universe + 512 slots).
    last_dmx: Mutex<Vec<u8>>,
    /// Payload of the last universe map.
    last_map: Mutex<Vec<u8>>,
}

/// Reads the pty master and decodes `[AA 55 type len_lo len_hi payload]` until `stop`.
fn spawn_esp(mut master: TTYPort, decoded: Arc<Decoded>, stop: Arc<AtomicBool>) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        master.set_timeout(Duration::from_millis(50)).unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        while !stop.load(Ordering::SeqCst) {
            if let Ok(n) = master.read(&mut chunk) {
                buf.extend_from_slice(&chunk[..n]);
            }
            loop {
                // Resync on the magic; skipped bytes are garbage.
                let Some(start) = buf.windows(2).position(|w| w == [0xaa, 0x55]) else { break };
                if start > 0 {
                    decoded.garbage.fetch_add(start as u64, Ordering::Relaxed);
                    buf.drain(..start);
                }
                if buf.len() < 5 {
                    break;
                }
                let len = usize::from(buf[3]) | (usize::from(buf[4]) << 8);
                if buf.len() < 5 + len {
                    break;
                }
                let payload: Vec<u8> = buf[5..5 + len].to_vec();
                match buf[2] {
                    TYPE_DMX_FRAME if len == 513 => {
                        decoded.dmx_frames.fetch_add(1, Ordering::Relaxed);
                        *decoded.last_dmx.lock().unwrap() = payload;
                    }
                    TYPE_UNIVERSE_MAP => {
                        decoded.maps.fetch_add(1, Ordering::Relaxed);
                        *decoded.last_map.lock().unwrap() = payload;
                    }
                    TYPE_VERSION_REQ if len == 0 => {
                        decoded.version_requests.fetch_add(1, Ordering::Relaxed);
                    }
                    _ => {
                        decoded.garbage.fetch_add(5 + len as u64, Ordering::Relaxed);
                    }
                }
                buf.drain(..5 + len);
            }
        }
    })
}

/// DMX frames per second over `window`.
fn measure_fps(decoded: &Decoded, window: Duration) -> f64 {
    let start = Instant::now();
    let before = decoded.dmx_frames.load(Ordering::Relaxed);
    std::thread::sleep(window);
    (decoded.dmx_frames.load(Ordering::Relaxed) - before) as f64 / start.elapsed().as_secs_f64()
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

/// Events of the recording channel as JSON.
fn events(ui: &RecordingChannel) -> Vec<Value> {
    ui.events.lock().unwrap().iter().map(|j| serde_json::from_str(j).unwrap()).collect()
}

#[test]
fn native_serial_sink_streams_dmx_frames_at_engine_rate() {
    // The connector's open port: a pty slave in the app's handle table.
    let (master, slave) = TTYPort::pair().unwrap();
    let path = slave.name().unwrap();
    let ports = Arc::new(SerialPorts::default());
    let handle = ports.attach(&path, Box::new(slave), "main", |_| {}).unwrap();
    let token = port_token(handle);

    let decoded = Arc::new(Decoded::default());
    let stop_esp = Arc::new(AtomicBool::new(false));
    let esp = spawn_esp(master, decoded.clone(), stop_esp.clone());

    // The engine with a fixture show and a serial-esp sink for universe 1.
    let engine = EngineHandle::spawn(RunnerConfig { serial: Some(ports.clone()), ..RunnerConfig::default() }).expect("engine");
    let ui = Arc::new(RecordingChannel::default());
    engine.send(EngineCommand::Subscribe(ui.clone())).unwrap();
    let fx = fixtures::load(&fixtures::fixture_paths()[0]);
    let mut layout = None;
    for step in fx.steps {
        if let Step::Commands(cmds) = step {
            for c in cmds {
                match c {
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
    let spec = json!({"kind": "serial-esp", "encoding": "esp-dmx", "portToken": token, "universes": [1]});
    engine.send(EngineCommand::SetSinks(vec![SinkAssignment { connector_id: "esp-1".into(), spec }])).unwrap();

    // Universe map first, then the engine's (non-black) frames.
    wait_for(10, "a non-black DMX frame", || {
        let f = decoded.last_dmx.lock().unwrap().clone();
        (f.len() == 513 && f[1..].iter().any(|&b| b != 0)).then_some(())
    });
    assert_eq!(*decoded.last_map.lock().unwrap(), vec![1, 1], "universe map [count 1, universe 1]");
    assert_eq!(decoded.last_dmx.lock().unwrap()[0], 1);

    let idle_fps = measure_fps(&decoded, Duration::from_secs(3));

    // Busy UI: floods of engine packets plus the connector writing to the same port.
    let stop = Arc::new(AtomicBool::new(false));
    let layout = layout.expect("fixture has a layout packet");
    let mut hammers: Vec<std::thread::JoinHandle<u64>> = (0..2)
        .map(|_| {
            let (tx, stop, layout) = (engine.sender(), stop.clone(), layout.clone());
            std::thread::spawn(move || {
                let mut n = 0u64;
                while !stop.load(Ordering::SeqCst) {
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
    let connector_writes = {
        let (writer, stop) = (ports.writer(handle).unwrap(), stop.clone());
        std::thread::spawn(move || {
            let mut n = 0u64;
            while !stop.load(Ordering::SeqCst) {
                writer.write_all(&[0xaa, 0x55, TYPE_VERSION_REQ, 0, 0]).unwrap();
                n += 1;
                std::thread::sleep(Duration::from_millis(1));
            }
            n
        })
    };
    let busy_fps = measure_fps(&decoded, Duration::from_secs(3));
    stop.store(true, Ordering::SeqCst);
    let flood: u64 = hammers.drain(..).map(|h| h.join().unwrap()).sum();
    let version_writes = connector_writes.join().unwrap();
    let timing = engine.timing();

    let all = events(&ui);
    let stats: Vec<&Value> = all.iter().filter(|e| e["type"] == "sink.stats").collect();
    let errors: Vec<&Value> = all.iter().filter(|e| e["type"] == "sink.error" || e["type"] == "engine.failed").collect();
    eprintln!(
        "[serial-e2e] DMX frames/s idle {idle_fps:.1}, busy {busy_fps:.1} ({flood} engine commands, {version_writes} connector writes); \
         engine frame interval p50 {:.2} ms p99 {:.2} ms; last sink.stats {}",
        timing.p50_ms,
        timing.p99_ms,
        stats.last().map(|v| v.to_string()).unwrap_or_default()
    );
    assert!(errors.is_empty(), "errors: {errors:?}");
    // Engine at 62.5 Hz (16 ms); one DMX frame per engine frame.
    assert!((58.0..=64.0).contains(&idle_fps), "idle rate {idle_fps:.1}/s");
    assert!((58.0..=64.0).contains(&busy_fps), "busy rate {busy_fps:.1}/s");
    // Every byte belonged to a well-formed packet: frames and connector writes never interleaved.
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(decoded.garbage.load(Ordering::Relaxed), 0, "bytes outside well-formed packets");
    assert_eq!(decoded.version_requests.load(Ordering::Relaxed), version_writes);
    assert_eq!(decoded.maps.load(Ordering::Relaxed), 1, "the map is sent once while the universes stay");
    let s = stats.last().expect("sink.stats event");
    assert_eq!(s["connectorId"], "esp-1");
    assert!(s["fps"].as_f64().unwrap() > 55.0, "{s}");

    // The spec disappears (connector flashing / closed): writing stops right away.
    engine.send(EngineCommand::SetSinks(vec![])).unwrap();
    let removed_at = Instant::now();
    wait_for(20, "the sink removal", || {
        let n = decoded.dmx_frames.load(Ordering::Relaxed);
        std::thread::sleep(Duration::from_millis(300));
        (decoded.dmx_frames.load(Ordering::Relaxed) == n).then_some(())
    });
    eprintln!("[serial-e2e] frames stopped {:.2} s after the removal was queued (flood tail)", removed_at.elapsed().as_secs_f64());
    assert!(measure_fps(&decoded, Duration::from_millis(1000)) < 0.5);

    // Back on, then the connector closes its port: one fatal sink.error, no more stats.
    let spec = json!({"kind": "serial-esp", "encoding": "esp-dmx", "portToken": token, "universes": [1, 2]});
    engine.send(EngineCommand::SetSinks(vec![SinkAssignment { connector_id: "esp-1".into(), spec }])).unwrap();
    wait_for(5, "frames again", || (measure_fps(&decoded, Duration::from_millis(300)) > 30.0).then_some(()));
    // The changed universe list is sent as a new map.
    assert_eq!(*decoded.last_map.lock().unwrap(), vec![2, 1, 2]);
    ports.close(handle).unwrap();
    let fatal = wait_for(5, "a fatal sink.error", || events(&ui).into_iter().find(|e| e["type"] == "sink.error"));
    assert_eq!(fatal["connectorId"], "esp-1");
    assert_eq!(fatal["fatal"], true);

    // A stale token (the closed handle) is not resolvable: fatal right away.
    let spec = json!({"kind": "serial-esp", "encoding": "esp-color", "portToken": token, "channels": {"r": 0, "g": 1, "b": 2, "dimmer": -1}, "heartbeatMs": 1000});
    engine.send(EngineCommand::SetSinks(vec![SinkAssignment { connector_id: "now-1".into(), spec }])).unwrap();
    let stale = wait_for(5, "the stale token error", || events(&ui).into_iter().find(|e| e["type"] == "sink.error" && e["connectorId"] == "now-1"));
    assert_eq!(stale["fatal"], true);

    engine.shutdown();
    stop_esp.store(true, Ordering::SeqCst);
    esp.join().unwrap();
}

#[test]
fn native_color_sink_sends_changes_and_heartbeats_over_a_pty() {
    let (master, slave) = TTYPort::pair().unwrap();
    let path = slave.name().unwrap();
    let ports = Arc::new(SerialPorts::default());
    let handle = ports.attach(&path, Box::new(slave), "main", |_| {}).unwrap();
    let decoded = Arc::new(Decoded::default());
    let stop_esp = Arc::new(AtomicBool::new(false));
    let esp = spawn_esp_color(master, decoded.clone(), stop_esp.clone());

    // An empty engine renders a black universe: the color never changes, so only heartbeats go out.
    let engine = EngineHandle::spawn(RunnerConfig { serial: Some(ports.clone()), ..RunnerConfig::default() }).expect("engine");
    let spec = json!({"kind": "serial-esp", "encoding": "esp-color", "portToken": port_token(handle),
        "channels": {"r": 0, "g": 1, "b": 2, "dimmer": -1}, "heartbeatMs": 200});
    engine.send(EngineCommand::SetSinks(vec![SinkAssignment { connector_id: "now-1".into(), spec }])).unwrap();
    std::thread::sleep(Duration::from_millis(1100));
    let n = decoded.dmx_frames.load(Ordering::Relaxed);
    // First frame + one heartbeat per 200 ms ≈ 6 in 1.1 s (not one per engine frame).
    assert!((4..=7).contains(&n), "color commands in 1.1 s: {n}");
    assert_eq!(*decoded.last_dmx.lock().unwrap(), vec![0, 0, 0, 255], "black, full brightness without a dimmer");
    assert_eq!(decoded.garbage.load(Ordering::Relaxed), 0);
    engine.shutdown();
    stop_esp.store(true, Ordering::SeqCst);
    esp.join().unwrap();
}

/// Like [`spawn_esp`], but counts `TYPE_COLOR_CMD` packets (into `dmx_frames` / `last_dmx`).
fn spawn_esp_color(mut master: TTYPort, decoded: Arc<Decoded>, stop: Arc<AtomicBool>) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        master.set_timeout(Duration::from_millis(50)).unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0u8; 256];
        while !stop.load(Ordering::SeqCst) {
            if let Ok(n) = master.read(&mut chunk) {
                buf.extend_from_slice(&chunk[..n]);
            }
            while buf.len() >= 9 {
                if buf[..5] == [0xaa, 0x55, 0x20, 4, 0] {
                    decoded.dmx_frames.fetch_add(1, Ordering::Relaxed);
                    *decoded.last_dmx.lock().unwrap() = buf[5..9].to_vec();
                    buf.drain(..9);
                } else {
                    decoded.garbage.fetch_add(1, Ordering::Relaxed);
                    buf.drain(..1);
                }
            }
        }
    })
}
