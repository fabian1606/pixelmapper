//! Opt-in native show test (million-channels goal): the native engine host
//! under a realistic 1M-channel show, driven only through its command
//! interface, like the desktop app drives it.
//!
//! - Packets from the app's own TS builders (`tests/native-show/gen-show.gen.test.ts`):
//!   layout 0x14, channels 0x15 (every channel its own playing chaser), effects
//!   0x17, intensity map 0x18, modifiers 0x16 (waveform + color-adjust on every
//!   pixel) with its plugin table; every built-in plugin loaded through the
//!   native (wasmtime) runtime.
//! - One Art-Net sink with every universe (manual `ip` routes on loopback)
//!   through the in-process bridge and the real backend to a UDP listener
//!   that counts ArtDmx per Port-Address and sequence gaps.
//! - A UI stand-in pulls previews at 60 Hz (keeps the newest, acks it).
//! - An edit stream while it runs: channel deltas 0x1B (10/s), layout deltas
//!   0x1C (4/s), fader factors 0x1D (20/s), a full layout 0x14 every 15 s.
//!
//! - The listener runs with real-time scheduling: it stands for the nodes
//!   (separate devices), so a starved listener's socket overflow is not
//!   counted as lost output (`PM_SHOW_LISTENER=plain` for default scheduling).
//!
//! Reports, per 15 s window and overall: engine frame interval p50/p99/max
//! and overruns (`EngineHandle::timing`, last 1,024 intervals), the tick's
//! stage timings and process CPU (`EngineHandle::stages`, `stages.rs`),
//! ArtDmx rate per universe and losses, frame sets handed to the bridge per
//! second (`sink.stats`), preview rate, two responsiveness probes (a 10 ms
//! sleep loop at default and at user-interactive QoS: wake-up lateness) and
//! the process CPU per 50 ms window (bursts). Reports only; fails on engine /
//! sink errors or a silent universe.
//!
//! Run (release; generate the packets first, ~100 MB, not committed):
//! `PM_SHOW_OUT=<dir> bunx vitest run --config tests/native-show/vitest.config.ts`
//! `PM_SHOW_DIR=<dir> cargo test --manifest-path src-tauri/Cargo.toml --release -- --ignored native_show --nocapture`
//! Env: `PM_SHOW_SECS` (measurement, default 60); `PM_SHOW_SKIP` = comma list of
//! `effects`, `modifiers`, `edits`, `sinks` (no Art-Net sink), `previews` (no
//! UI subscription) to leave a part out (cost attribution).

use std::collections::HashMap;
use std::fs;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pmnet_bridge::backend::pixelmapper_net::{BackendConfig, PixelmapperNetBackend};
use pmnet_bridge::bridge::{Bridge, BridgeConfig};
use serde_json::{json, Value};

use crate::engine::command::{EngineCommand, MODIFIERS_PACKET_TYPE};
use crate::engine::runner::{EngineHandle, RunnerConfig};
use crate::engine::sinks::artnet_link::BridgeLink;
use crate::engine::sinks::SinkAssignment;
use crate::engine::ui::UiChannel;

// ── Constants ────────────────────────────────────────

/// Art-Net OpCode of ArtDmx (little endian on the wire).
const OP_DMX: u16 = 0x5000;
/// DMX slots per universe.
const UNIVERSE: usize = 512;
/// Window of one report line.
const WINDOW: Duration = Duration::from_secs(15);

// ── UI stand-in ──────────────────────────────────────

/// Keeps the newest preview, counts events; errors are kept for the verdict.
#[derive(Default)]
struct ShowUi {
    latest: Mutex<Option<Vec<u8>>>,
    previews: AtomicU64,
    errors: Mutex<Vec<String>>,
    plugin_errors: AtomicU64,
    last_stats: Mutex<Option<Value>>,
    /// Sum of `sink.stats` fps / drops and the number of stats events (frame
    /// sets handed to the bridge per second over the run; reset after warm-up).
    stats_sum: Mutex<(f64, u64, u64)>,
}

impl UiChannel for ShowUi {
    fn send_preview(&self, bytes: Vec<u8>) -> Result<(), String> {
        self.previews.fetch_add(1, Ordering::Relaxed);
        *self.latest.lock().unwrap() = Some(bytes);
        Ok(())
    }
    fn send_event(&self, json: String) -> Result<(), String> {
        if json.contains("plugin-error") {
            self.plugin_errors.fetch_add(1, Ordering::Relaxed);
            let mut e = self.errors.lock().unwrap();
            if e.len() < 20 {
                e.push(json);
            }
        } else if json.contains("sink.error") || json.contains("engine.failed") {
            self.errors.lock().unwrap().push(json);
        } else if json.contains("sink.stats") {
            let v: Option<Value> = serde_json::from_str(&json).ok();
            if let Some(v) = &v {
                let mut sum = self.stats_sum.lock().unwrap();
                sum.0 += v["fps"].as_f64().unwrap_or(0.0);
                sum.1 += v["drops"].as_u64().unwrap_or(0);
                sum.2 += 1;
            }
            *self.last_stats.lock().unwrap() = v;
        }
        Ok(())
    }
}

/// Sequence number of an encoded preview (offset 4, `preview.rs`).
fn preview_seq(bytes: &[u8]) -> u32 {
    u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]])
}

// ── Listener ─────────────────────────────────────────

/// ArtDmx counters per Port-Address (reset by `reset`).
#[derive(Default)]
struct Counters {
    packets: Vec<u64>,
    lost: Vec<u64>,
    last_seq: Vec<Option<u8>>,
    non_zero: Vec<bool>,
}

/// Receives ArtDmx until `stop`; counts per Port-Address and sequence gaps.
fn listen(socket: UdpSocket, counters: Arc<Mutex<Counters>>, stop: Arc<AtomicBool>) {
    let mut buf = [0u8; 1024];
    while !stop.load(Ordering::Relaxed) {
        let Ok(n) = socket.recv(&mut buf) else { continue };
        if n < 18 || &buf[..8] != b"Art-Net\0" || u16::from_le_bytes([buf[8], buf[9]]) != OP_DMX {
            continue;
        }
        let seq = buf[12];
        let pa = usize::from(buf[15] & 0x7F) << 8 | usize::from(buf[14]);
        let mut c = counters.lock().unwrap();
        if pa >= c.packets.len() {
            continue;
        }
        c.packets[pa] += 1;
        if let Some(prev) = c.last_seq[pa] {
            let delta = (u16::from(seq) + 255 - u16::from(prev)) % 255;
            c.lost[pa] += u64::from(delta.saturating_sub(1));
        }
        c.last_seq[pa] = Some(seq);
        let len = usize::from(u16::from_be_bytes([buf[16], buf[17]]));
        if buf[18..(18 + len).min(n)].iter().any(|&v| v != 0) {
            c.non_zero[pa] = true;
        }
    }
}

// ── Responsiveness probe ─────────────────────────────

/// A thread at default scheduling (or user-interactive QoS, the class of the
/// app's UI threads, with `interactive`) that sleeps 10 ms in a loop and records
/// how late each wake-up is (µs), until `stop`: how the rest of the system
/// fares next to the engine's real-time threads.
fn probe(lateness: Arc<Mutex<Vec<f64>>>, stop: Arc<AtomicBool>, interactive: bool) {
    const PERIOD: Duration = Duration::from_millis(10);
    if interactive {
        crate::engine::activity::set_user_interactive_qos();
    }
    while !stop.load(Ordering::Relaxed) {
        let t = Instant::now();
        std::thread::sleep(PERIOD);
        let late = t.elapsed().saturating_sub(PERIOD).as_secs_f64() * 1e6;
        lateness.lock().unwrap().push(late);
    }
}

/// Process CPU per 50 ms window (cores busy), sampled on a real-time thread
/// until `stop`: shows whether the process ever takes every core in a burst.
fn cpu_sampler(windows: Arc<Mutex<Vec<f64>>>, stop: Arc<AtomicBool>) {
    const WINDOW_LEN: Duration = Duration::from_millis(50);
    crate::engine::activity::raise_thread_priority(crate::engine::timer::FRAME_PERIOD, Duration::from_millis(1));
    let (mut t, mut cpu) = (Instant::now(), crate::engine::stages::process_cpu_seconds());
    while !stop.load(Ordering::Relaxed) {
        std::thread::sleep(WINDOW_LEN);
        let (now, c) = (Instant::now(), crate::engine::stages::process_cpu_seconds());
        windows.lock().unwrap().push((c - cpu) / now.duration_since(t).as_secs_f64());
        (t, cpu) = (now, c);
    }
}

// ── Fixture files ────────────────────────────────────

/// Reads a file of the show directory.
fn read(dir: &Path, name: &str) -> Vec<u8> {
    fs::read(dir.join(name)).unwrap_or_else(|e| panic!("{}: {e} (generate the show first, see the module docs)", dir.join(name).display()))
}

/// Every `<prefix>-<k>.bin` of the directory, by k.
fn numbered(dir: &Path, prefix: &str) -> Vec<Vec<u8>> {
    (0..).map(|k| dir.join(format!("{prefix}-{k}.bin"))).take_while(|p| p.exists()).map(|p| fs::read(p).unwrap()).collect()
}

/// Built-in plugin wasm of a `sha256:<hex>` hash (`public/plugins/`).
fn plugin_wasm(hash: &str) -> Vec<u8> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../public/plugins").join(format!("{}.wasm", hash.trim_start_matches("sha256:")));
    fs::read(&path).unwrap_or_else(|e| panic!("{}: {e} (bun run build:plugins)", path.display()))
}

/// Percentile of a sorted slice.
fn pct(sorted: &[f64], p: f64) -> f64 {
    sorted[((sorted.len() - 1) as f64 * p).round() as usize]
}

// ── Test ─────────────────────────────────────────────

#[test]
#[ignore = "1M show measurement (≥ 60 s, release, needs PM_SHOW_DIR): see the module docs"]
fn native_show_one_million_channels() {
    let Some(dir) = std::env::var_os("PM_SHOW_DIR").map(PathBuf::from) else {
        eprintln!("[native-show] SKIPPED: PM_SHOW_DIR not set");
        return;
    };
    let secs: u64 = std::env::var("PM_SHOW_SECS").ok().and_then(|v| v.parse().ok()).unwrap_or(60).max(15);
    let skip = std::env::var("PM_SHOW_SKIP").unwrap_or_default();
    let skips = |part: &str| skip.split(',').any(|s| s.trim() == part);
    let layout = read(&dir, "layout.bin");
    let layout_2 = read(&dir, "layout-2.bin");
    // `f32 metersPerUnit; u32 fixtures` — one strip (fixture) per universe.
    let universes = u32::from_le_bytes([layout[4], layout[5], layout[6], layout[7]]) as usize;
    let table: Vec<String> = serde_json::from_slice(&read(&dir, "modifiers.json")).unwrap();
    let builtins: Vec<String> = serde_json::from_slice(&read(&dir, "plugins.json")).unwrap();
    let chan_deltas = numbered(&dir, "chan-delta");
    let layout_deltas = numbered(&dir, "layout-delta");
    let factors = numbered(&dir, "factors");

    // Listener on a free loopback port with a large receive buffer.
    let socket = socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::DGRAM, Some(socket2::Protocol::UDP)).expect("udp socket");
    // The largest receive buffer the kernel grants (8 MB requests fail
    // against `kern.ipc.maxsockbuf` and left the 786 KB default: less than
    // one frame set of ArtDmx, so a briefly preempted listener lost packets).
    let rcvbuf = [8usize << 20, 7 << 20, 6 << 20, 4 << 20, 2 << 20].into_iter().find(|&n| socket.set_recv_buffer_size(n).is_ok()).unwrap_or(0);
    eprintln!("[native-show] listener receive buffer {} KB (asked {} KB)", socket.recv_buffer_size().unwrap_or(0) >> 10, rcvbuf >> 10);
    socket.bind(&SocketAddr::from((Ipv4Addr::LOCALHOST, 0)).into()).expect("bind loopback");
    let socket: UdpSocket = socket.into();
    socket.set_read_timeout(Some(Duration::from_millis(50))).unwrap();
    let listen_addr = socket.local_addr().unwrap();
    let counters = Arc::new(Mutex::new(Counters { packets: vec![0; universes + 2], lost: vec![0; universes + 2], last_seq: vec![None; universes + 2], non_zero: vec![false; universes + 2] }));
    let stop = Arc::new(AtomicBool::new(false));
    let listener = {
        let (c, s) = (counters.clone(), stop.clone());
        std::thread::spawn(move || {
            // The listener stands for the nodes (separate devices with their
            // own CPU): real-time scheduling, so a starved listener's socket
            // overflow is not counted as lost output.
            // `PM_SHOW_LISTENER=plain`: default scheduling (cost attribution).
            if !std::env::var("PM_SHOW_LISTENER").is_ok_and(|v| v == "plain") {
                crate::engine::activity::raise_thread_priority(crate::engine::timer::FRAME_PERIOD, crate::engine::timer::COMPUTATION_BUDGET);
            }
            listen(socket, c, s)
        })
    };

    // Real backend on loopback; `ip` routes go to the listener.
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let (backend, bridge) = rt.block_on(async {
        let mut cfg = BackendConfig::local(vec![listen_addr]);
        cfg.controller.node_port = listen_addr.port();
        let backend = Arc::new(PixelmapperNetBackend::start(cfg).await);
        let bridge = Bridge::new(backend.clone(), BridgeConfig::default());
        (backend, bridge)
    });

    // Engine with the app's packets, in the order the app sends them on open.
    let link = Arc::new(BridgeLink::with_bridge(rt.handle().clone(), bridge.clone()));
    let engine = EngineHandle::spawn(RunnerConfig { artnet: Some(link), ..RunnerConfig::default() }).expect("engine");
    let ui = Arc::new(ShowUi::default());
    if !skips("previews") {
        engine.send(EngineCommand::Subscribe(ui.clone())).unwrap();
    }
    engine.send(EngineCommand::SetBpm(120.0)).unwrap();
    // Epoch = now, as the app's page load sends it. An epoch of 0 put the
    // engine clock ~1.8e12 ms past it: f32 then has no fractional beats, so
    // every chaser, motion segment and texture froze (all-zero output).
    engine.send(EngineCommand::SetEpoch(crate::engine::clock::system_now_ms())).unwrap();
    let t_load = Instant::now();
    for hash in &builtins {
        engine.load_plugin(hash.clone(), plugin_wasm(hash)).unwrap();
    }
    let plugins_ms = t_load.elapsed().as_millis();
    engine.send(EngineCommand::Dispatch { packet_type: 0x14, data: layout.clone() }).unwrap();
    engine.send(EngineCommand::Dispatch { packet_type: 0x15, data: read(&dir, "channels.bin") }).unwrap();
    engine.send(EngineCommand::Dispatch { packet_type: 0x18, data: read(&dir, "intensity.bin") }).unwrap();
    if !skips("effects") {
        engine.send(EngineCommand::Dispatch { packet_type: 0x17, data: read(&dir, "effects.bin") }).unwrap();
    }
    if !skips("modifiers") {
        engine.send(EngineCommand::SyncModifiers { packet: read(&dir, "modifiers.bin"), plugins: table.clone() }).unwrap();
    }
    assert_eq!(MODIFIERS_PACKET_TYPE, 0x16);
    let routes: Vec<Value> = (1..=universes).map(|u| json!({"universe": u, "target": {"ip": "127.0.0.1", "portAddress": u}})).collect();
    let spec = json!({"kind": "artnet", "bridge": {"transport": "in-process"}, "sync": true, "routes": routes});
    if !skips("sinks") {
        engine.send(EngineCommand::SetSinks(vec![SinkAssignment { connector_id: "show".into(), spec }])).unwrap();
    }

    // UI stand-in: pull the newest preview at 60 Hz, ack it, keep the last DMX.
    let preview_stop = Arc::new(AtomicBool::new(false));
    let pulled = Arc::new(AtomicU64::new(0));
    let last_dmx: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    let puller = {
        let (ui, stop, pulled, last_dmx, tx) = (ui.clone(), preview_stop.clone(), pulled.clone(), last_dmx.clone(), engine.sender());
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                if let Some(p) = ui.latest.lock().unwrap().take() {
                    pulled.fetch_add(1, Ordering::Relaxed);
                    let _ = tx.send(EngineCommand::PreviewAck(preview_seq(&p)));
                    // DMX starts after the 56-byte header and the signature values (u32 count at 44).
                    let sigs = u32::from_le_bytes([p[44], p[45], p[46], p[47]]) as usize;
                    *last_dmx.lock().unwrap() = p[56 + sigs * 4..].to_vec();
                }
                std::thread::sleep(Duration::from_micros(16_667));
            }
        })
    };

    // Responsiveness probes at default and user-interactive QoS (cleared after warm-up).
    let probes: Vec<(&str, Arc<Mutex<Vec<f64>>>, std::thread::JoinHandle<()>)> = [("default QoS", false), ("user-interactive QoS", true)]
        .into_iter()
        .map(|(name, interactive)| {
            let lateness = Arc::new(Mutex::new(Vec::new()));
            let (l, s) = (lateness.clone(), preview_stop.clone());
            (name, lateness, std::thread::spawn(move || probe(l, s, interactive)))
        })
        .collect();

    let cpu_windows: Arc<Mutex<Vec<f64>>> = Arc::new(Mutex::new(Vec::new()));
    let sampler = {
        let (w, s) = (cpu_windows.clone(), preview_stop.clone());
        std::thread::spawn(move || cpu_sampler(w, s))
    };

    // Warm-up (load + first frames), then the measured run with the edit stream.
    std::thread::sleep(Duration::from_secs(8));
    probes.iter().for_each(|(_, l, _)| l.lock().unwrap().clear());
    cpu_windows.lock().unwrap().clear();
    *ui.stats_sum.lock().unwrap() = (0.0, 0, 0);
    eprintln!("[native-show] {universes} universes, plugins compiled+queued in {plugins_ms} ms, warm-up timing {:?}", engine.timing());
    let reset = |c: &Arc<Mutex<Counters>>| {
        let mut c = c.lock().unwrap();
        c.packets.iter_mut().for_each(|v| *v = 0);
        c.lost.iter_mut().for_each(|v| *v = 0);
    };
    reset(&counters);
    engine.reset_stages();
    let overruns_start = engine.timing().overruns;
    let previews_start = (ui.previews.load(Ordering::Relaxed), pulled.load(Ordering::Relaxed));
    let start = Instant::now();
    let mut next_window = start + WINDOW;
    let mut windows = Vec::new();
    let mut sent: HashMap<&str, u64> = HashMap::new();
    let mut tick = 0u64;
    let mut window_previews = previews_start.1;
    let edits = !skips("edits");
    while start.elapsed() < Duration::from_secs(secs) {
        if !edits {
            std::thread::sleep(Duration::from_millis(50));
            if Instant::now() >= next_window {
                next_window += WINDOW;
                let t = engine.timing();
                eprintln!("[native-show] t={:>3.0}s window: interval p50 {:.2} p99 {:.2} max {:.2} ms, overruns total {}", start.elapsed().as_secs_f64(), t.p50_ms, t.p99_ms, t.max_ms, t.overruns);
                eprintln!("[native-show]   stages {}", engine.stages());
                windows.push(t);
            }
            continue;
        }
        // 50 ms steps: factors every step, channel deltas every 2nd, layout deltas every 5th, full layout every 15 s.
        engine.send(EngineCommand::Dispatch { packet_type: 0x1D, data: factors[tick as usize % factors.len()].clone() }).unwrap();
        *sent.entry("0x1D").or_default() += 1;
        if tick % 2 == 0 {
            engine.send(EngineCommand::Dispatch { packet_type: 0x1B, data: chan_deltas[(tick / 2) as usize % chan_deltas.len()].clone() }).unwrap();
            *sent.entry("0x1B").or_default() += 1;
        }
        if tick % 5 == 0 {
            engine.send(EngineCommand::Dispatch { packet_type: 0x1C, data: layout_deltas[(tick / 5) as usize % layout_deltas.len()].clone() }).unwrap();
            *sent.entry("0x1C").or_default() += 1;
        }
        if tick % 300 == 150 {
            let full = if (tick / 300) % 2 == 0 { layout_2.clone() } else { layout.clone() };
            engine.send(EngineCommand::Dispatch { packet_type: 0x14, data: full }).unwrap();
            *sent.entry("0x14").or_default() += 1;
        }
        tick += 1;
        std::thread::sleep(Duration::from_millis(50));
        if Instant::now() >= next_window {
            next_window += WINDOW;
            let t = engine.timing();
            let p = pulled.load(Ordering::Relaxed);
            let rate = (p - window_previews) as f64 / WINDOW.as_secs_f64();
            window_previews = p;
            eprintln!(
                "[native-show] t={:>3.0}s window: interval p50 {:.2} p99 {:.2} max {:.2} ms, overruns total {}, previews pulled {:.1}/s",
                start.elapsed().as_secs_f64(), t.p50_ms, t.p99_ms, t.max_ms, t.overruns, rate
            );
            eprintln!("[native-show]   stages {}", engine.stages());
            windows.push(t);
        }
    }
    let wall = start.elapsed().as_secs_f64();
    let timing = engine.timing();
    let stages = engine.stages();
    let (pv, pp) = (ui.previews.load(Ordering::Relaxed) - previews_start.0, pulled.load(Ordering::Relaxed) - previews_start.1);
    let dmx = last_dmx.lock().unwrap().clone();
    stop.store(true, Ordering::Relaxed);
    preview_stop.store(true, Ordering::Relaxed);
    let stats = ui.last_stats.lock().unwrap().clone();
    let stats_sum = *ui.stats_sum.lock().unwrap();
    sampler.join().unwrap();
    let mut cpu_windows = cpu_windows.lock().unwrap().clone();
    cpu_windows.sort_by(f64::total_cmp);
    let lateness: Vec<(&str, Vec<f64>)> = probes
        .into_iter()
        .map(|(name, l, handle)| {
            handle.join().unwrap();
            let mut late = l.lock().unwrap().clone();
            late.sort_by(f64::total_cmp);
            (name, late)
        })
        .collect();
    let errors = ui.errors.lock().unwrap().clone();
    let plugin_errors = ui.plugin_errors.load(Ordering::Relaxed);
    puller.join().unwrap();
    listener.join().unwrap();
    engine.shutdown();
    backend.shutdown();

    // ── Report ──
    let c = counters.lock().unwrap();
    let per: Vec<f64> = c.packets[1..=universes].iter().map(|&n| n as f64 / wall).collect();
    let mut sorted = per.clone();
    sorted.sort_by(f64::total_cmp);
    let received: u64 = c.packets[1..=universes].iter().sum();
    let lost: u64 = c.lost[1..=universes].iter().sum();
    let silent = c.packets[1..=universes].iter().filter(|&&n| n == 0).count();
    let non_zero_universes = c.non_zero[1..=universes].iter().filter(|&&b| b).count();
    let worst_p99 = windows.iter().map(|w| w.p99_ms).fold(timing.p99_ms, f64::max);
    let worst_max = windows.iter().map(|w| w.max_ms).fold(timing.max_ms, f64::max);
    let lit = dmx.iter().filter(|&&v| v != 0).count();
    eprintln!("[native-show] run {wall:.1} s, skipped [{skip}], edits sent {sent:?}");
    eprintln!(
        "[native-show] engine frames {} | last window interval p50 {:.2} p99 {:.2} max {:.2} ms | worst window p99 {worst_p99:.2} max {worst_max:.2} ms | overruns in run {}",
        timing.frames, timing.p50_ms, timing.p99_ms, timing.max_ms, timing.overruns - overruns_start
    );
    eprintln!(
        "[native-show] ArtDmx per universe min {:.1} p50 {:.1} max {:.1}/s; total {:.0}/s; lost {lost} of {} ({:.3} %); silent universes {silent}; universes with non-zero data {non_zero_universes}",
        sorted[0], pct(&sorted, 0.5), sorted[sorted.len() - 1], received as f64 / wall, received + lost,
        100.0 * lost as f64 / (received + lost).max(1) as f64
    );
    eprintln!("[native-show] previews sent {:.1}/s, pulled+acked {:.1}/s; last preview {} B DMX, {lit} non-zero; plugin errors {plugin_errors}", pv as f64 / wall, pp as f64 / wall, dmx.len());
    eprintln!("[native-show] stages over the run's last {} ticks: {stages}", stages.ticks);
    eprintln!("[native-show] last sink.stats {}", stats.map(|s| s.to_string()).unwrap_or_default());
    eprintln!(
        "[native-show] frame sets handed to the bridge {:.1}/s, replaced before sending {:.1}/s (sink.stats over {} s)",
        stats_sum.0 / stats_sum.2.max(1) as f64, stats_sum.1 as f64 / stats_sum.2.max(1) as f64, stats_sum.2
    );
    if !cpu_windows.is_empty() {
        eprintln!(
            "[native-show] process cores busy per 50 ms: p50 {:.2} p99 {:.2} max {:.2}; windows above 7 cores {}",
            pct(&cpu_windows, 0.5), pct(&cpu_windows, 0.99), cpu_windows[cpu_windows.len() - 1], cpu_windows.iter().filter(|&&c| c > 7.0).count()
        );
    }
    for (name, late) in lateness.iter().filter(|(_, l)| !l.is_empty()) {
        eprintln!(
            "[native-show] probe (10 ms sleep, {name}) lateness p50 {:.2} p99 {:.2} max {:.2} ms over {} wake-ups, {} later than 20 ms",
            pct(late, 0.5) / 1e3, pct(late, 0.99) / 1e3, late[late.len() - 1] / 1e3, late.len(), late.iter().filter(|&&l| l > 20e3).count()
        );
    }
    let (race, errors): (Vec<String>, Vec<String>) = errors.into_iter().partition(|e| e.contains("malformed JSON"));
    if !race.is_empty() {
        eprintln!("[native-show] WARNING: empty first dmxRoutes (known sink start-up race): {}", race.len());
    }
    assert!(errors.is_empty(), "errors: {errors:?}");
    if !skips("sinks") {
        assert_eq!(silent, 0, "universes without any ArtDmx in the run");
        // A show that renders all zeros measures nothing (see the epoch above).
        assert!(non_zero_universes > 0, "the show rendered all-zero output");
    }
    if !skips("previews") {
        assert!(lit > 0, "the show rendered all-zero output");
    }
    if !skips("previews") {
        assert!(dmx.len() >= universes * UNIVERSE - UNIVERSE, "preview DMX too short: {}", dmx.len());
    }
}
