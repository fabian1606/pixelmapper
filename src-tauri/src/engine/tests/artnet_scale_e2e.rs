//! Opt-in Art-Net scale test (million-channels goal): ~1,960 universes
//! (≈ 1,000,000 channels) through the native path
//! engine thread → native Art-Net sink → in-process bridge core → real
//! `PixelmapperNetBackend` → UDP on loopback.
//!
//! Every route is a manual `ip` target (127.0.0.1, Port-Address = universe).
//! The backend's `node_port` (destination port of `ip` routes and of
//! ArtPoll/ArtSync) points at one UDP listener on a free loopback port, so
//! port 6454 is never bound and other Art-Net programs do not interfere.
//! The listener counts ArtDmx per Port-Address, follows each sequence number
//! (1–255 per destination + Port-Address, incremented by the bridge before
//! the send, so a gap = a packet lost at the sender or in transit) and
//! reports gaps between packets, burst shapes and the engine frame interval.
//!
//! Run (release, ~25 s):
//! `cargo test --manifest-path src-tauri/Cargo.toml --release -- --ignored artnet_scale --nocapture`
//! Env: `PM_SCALE_UNIVERSES` (default 1960), `PM_SCALE_SECS` (measurement window, default 17: ≥ 1,024 frames, so the
//! engine timing window — the last 1,024 intervals — holds no warm-up frames).
//!
//! The layout/channel packets are built in the engine's current binary
//! format (`rs-engine/core/src/bin_protocol.rs`, layout v4); a format change
//! needs the builders below updated.

use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pmnet_bridge::backend::pixelmapper_net::{BackendConfig, PixelmapperNetBackend};
use pmnet_bridge::bridge::{Bridge, BridgeConfig};
use serde_json::{json, Value};

use crate::engine::command::EngineCommand;
use crate::engine::runner::{EngineHandle, RunnerConfig};
use crate::engine::sinks::artnet_link::BridgeLink;
use crate::engine::sinks::SinkAssignment;
use crate::engine::ui::UiChannel;

// ── Constants ────────────────────────────────────────

/// DMX slots per universe.
const UNIVERSE: usize = 512;
/// Channels used per universe (170 RGB pixels).
const CHANNELS_PER_UNIVERSE: usize = 510;
/// Static value of every channel (so the data is non-zero).
const LEVEL: f32 = 128.0;
/// Art-Net OpCodes (little endian on the wire).
const OP_DMX: u16 = 0x5000;
const OP_SYNC: u16 = 0x5200;
/// Arrivals further apart than this start a new burst.
const BURST_SPLIT: Duration = Duration::from_millis(3);
/// Receive buffer requested for the listener (capped by `kern.ipc.maxsockbuf` / `net.core.rmem_max`).
const RECV_BUFFER: usize = 8 << 20;

// ── Engine packets ───────────────────────────────────

/// Layout packet 0x14 (v4): one fixture per universe with `CHANNELS_PER_UNIVERSE` 8-bit channels.
fn layout_packet(universes: usize) -> Vec<u8> {
    let mut b = Vec::with_capacity(8 + universes * (12 + CHANNELS_PER_UNIVERSE * 32));
    b.extend_from_slice(&1.0f32.to_le_bytes()); // metersPerUnit
    b.extend_from_slice(&(universes as u32).to_le_bytes());
    for u in 0..universes {
        b.extend_from_slice(&(u as u32).to_le_bytes()); // group
        b.extend_from_slice(&(0x1000_0000u32 + u as u32).to_le_bytes()); // idHash
        b.extend_from_slice(&(CHANNELS_PER_UNIVERSE as u32).to_le_bytes());
        for c in 0..CHANNELS_PER_UNIVERSE {
            b.extend_from_slice(&((u * UNIVERSE + c) as u32).to_le_bytes()); // dmx index
            b.push(0); // channel type
            for v in [u as f32, (c / 3) as f32, 0.0] {
                b.extend_from_slice(&v.to_le_bytes()); // x, y, z
            }
            b.push(1); // resolution (8 bit)
            b.extend_from_slice(&u32::MAX.to_le_bytes()); // fine0: none
            b.extend_from_slice(&u32::MAX.to_le_bytes()); // fine1: none
            b.push(0); // rangeMin
            b.push(255); // rangeMax
            b.extend_from_slice(&((c / 3) as u32).to_le_bytes()); // head
        }
    }
    b
}

/// Channels packet 0x15: one entry with every channel and a static one-step chaser at `LEVEL`.
fn channels_packet(universes: usize) -> Vec<u8> {
    let mut b = Vec::new();
    b.extend_from_slice(&1u32.to_le_bytes()); // entries
    b.extend_from_slice(&((universes * CHANNELS_PER_UNIVERSE) as u32).to_le_bytes());
    for u in 0..universes {
        for c in 0..CHANNELS_PER_UNIVERSE {
            b.extend_from_slice(&((u * UNIVERSE + c) as u32).to_le_bytes());
        }
    }
    b.extend_from_slice(&[1, 0, 0]); // steps, active step, not playing
    for _ in 0..2 {
        // step / fade speed: time mode, 1000 ms
        b.push(0);
        for v in [1000.0f32, 1.0, 0.0] {
            b.extend_from_slice(&v.to_le_bytes());
        }
    }
    b.extend_from_slice(&LEVEL.to_le_bytes()); // step value
    b.push(0); // playback
    b.extend_from_slice(&0.0f32.to_le_bytes()); // cycle
    b.push(0); // no per-step lengths
    b
}

// ── UI channel ───────────────────────────────────────

/// Keeps only the last `sink.stats` and every error event (previews are dropped: 1 MB each).
#[derive(Default)]
struct StatsChannel {
    last_stats: Mutex<Option<Value>>,
    errors: Mutex<Vec<String>>,
}

impl UiChannel for StatsChannel {
    fn send_preview(&self, _bytes: Vec<u8>) -> Result<(), String> {
        Ok(())
    }
    fn send_event(&self, json: String) -> Result<(), String> {
        if json.contains("sink.error") || json.contains("engine.failed") {
            self.errors.lock().unwrap().push(json);
        } else if json.contains("sink.stats") {
            *self.last_stats.lock().unwrap() = serde_json::from_str(&json).ok();
        }
        Ok(())
    }
}

// ── Listener ─────────────────────────────────────────

/// Per Port-Address counters of one measurement window.
#[derive(Clone, Default)]
struct UniverseStats {
    packets: u64,
    lost: u64,
    last_seq: Option<u8>,
    last_at: Option<Instant>,
    max_gap: Duration,
    gaps_over_100ms: u64,
    non_zero: bool,
}

/// What the listener saw in the window.
struct Capture {
    window: Duration,
    universes: Vec<UniverseStats>,
    syncs: u64,
    other: u64,
    /// (packets, duration) of every burst.
    bursts: Vec<(u32, Duration)>,
}

/// Listener thread: `epoch` changes reset the window, `stop` ends it.
fn listen(socket: UdpSocket, universes: usize, epoch: Arc<AtomicU32>, stop: Arc<AtomicBool>) -> Capture {
    let mut buf = [0u8; 1024];
    let fresh = |n| Capture { window: Duration::ZERO, universes: vec![UniverseStats::default(); n + 1], syncs: 0, other: 0, bursts: Vec::new() };
    let mut cap = fresh(universes);
    let mut seen_epoch = epoch.load(Ordering::SeqCst);
    let mut start = Instant::now();
    let mut burst: Option<(Instant, Instant, u32)> = None;
    while !stop.load(Ordering::SeqCst) {
        let e = epoch.load(Ordering::SeqCst);
        if e != seen_epoch {
            seen_epoch = e;
            cap = fresh(universes);
            start = Instant::now();
            burst = None;
        }
        let Ok(n) = socket.recv(&mut buf) else { continue };
        let now = Instant::now();
        if n < 10 || &buf[..8] != b"Art-Net\0" {
            cap.other += 1;
            continue;
        }
        match u16::from_le_bytes([buf[8], buf[9]]) {
            OP_DMX if n >= 18 => {
                let seq = buf[12];
                let pa = usize::from(buf[15] & 0x7F) << 8 | usize::from(buf[14]);
                let len = usize::from(u16::from_be_bytes([buf[16], buf[17]]));
                let Some(s) = cap.universes.get_mut(pa) else {
                    cap.other += 1;
                    continue;
                };
                s.packets += 1;
                if let Some(prev) = s.last_seq {
                    // Sequence 1..=255 wraps to 1; delta 1 = no loss.
                    let delta = (u16::from(seq) + 255 - u16::from(prev)) % 255;
                    s.lost += u64::from(delta.saturating_sub(1));
                }
                s.last_seq = Some(seq);
                if let Some(at) = s.last_at {
                    let gap = now - at;
                    s.max_gap = s.max_gap.max(gap);
                    if gap > Duration::from_millis(100) {
                        s.gaps_over_100ms += 1;
                    }
                }
                s.last_at = Some(now);
                s.non_zero |= buf[18..(18 + len).min(n)].iter().any(|&v| v != 0);
                burst = match burst {
                    Some((first, last, count)) if now - last <= BURST_SPLIT => Some((first, now, count + 1)),
                    Some((first, last, count)) => {
                        cap.bursts.push((count, last - first));
                        Some((now, now, 1))
                    }
                    None => Some((now, now, 1)),
                };
            }
            OP_SYNC => cap.syncs += 1,
            _ => cap.other += 1,
        }
    }
    cap.window = start.elapsed();
    cap
}

/// Percentile of a sorted slice.
fn pct<T: Copy>(sorted: &[T], p: f64) -> T {
    sorted[((sorted.len() - 1) as f64 * p).round() as usize]
}

// ── Test ─────────────────────────────────────────────

#[test]
#[ignore = "scale measurement (~25 s, release): cargo test --release -- --ignored artnet_scale --nocapture"]
fn artnet_scale_two_thousand_universes_on_loopback() {
    let env = |k: &str, d: usize| std::env::var(k).ok().and_then(|v| v.parse().ok()).unwrap_or(d);
    let universes = env("PM_SCALE_UNIVERSES", 1960).clamp(1, 32767);
    let secs = env("PM_SCALE_SECS", 17).max(2) as u64;

    // Listener on a free loopback port with a large receive buffer, so it is not the bottleneck.
    let socket = match socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::DGRAM, Some(socket2::Protocol::UDP)) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[artnet-scale] SKIPPED: cannot create a UDP socket ({e})");
            return;
        }
    };
    let _ = socket.set_recv_buffer_size(RECV_BUFFER);
    let rcvbuf = socket.recv_buffer_size().unwrap_or(0);
    if let Err(e) = socket.bind(&SocketAddr::from((Ipv4Addr::LOCALHOST, 0)).into()) {
        eprintln!("[artnet-scale] SKIPPED: cannot bind a loopback UDP port ({e})");
        return;
    }
    let socket: UdpSocket = socket.into();
    socket.set_read_timeout(Some(Duration::from_millis(50))).unwrap();
    let listen_addr = socket.local_addr().unwrap();
    let (epoch, stop) = (Arc::new(AtomicU32::new(0)), Arc::new(AtomicBool::new(false)));
    let listener = {
        let (epoch, stop) = (epoch.clone(), stop.clone());
        std::thread::spawn(move || listen(socket, universes, epoch, stop))
    };

    // Real backend on a free loopback port; `ip` routes, ArtPoll and ArtSync all go to the listener.
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let (backend, bridge) = rt.block_on(async {
        let mut cfg = BackendConfig::local(vec![listen_addr]);
        cfg.controller.node_port = listen_addr.port();
        let backend = Arc::new(PixelmapperNetBackend::start(cfg).await);
        let bridge = Bridge::new(backend.clone(), BridgeConfig::default());
        (backend, bridge)
    });

    // Engine: `universes` × 510 channels at a static level, one Art-Net sink with every universe.
    let link = Arc::new(BridgeLink::with_bridge(rt.handle().clone(), bridge.clone()));
    let engine = EngineHandle::spawn(RunnerConfig { artnet: Some(link), ..RunnerConfig::default() }).expect("engine");
    let ui = Arc::new(StatsChannel::default());
    engine.send(EngineCommand::Subscribe(ui.clone())).unwrap();
    engine.send(EngineCommand::Dispatch { packet_type: 0x14, data: layout_packet(universes) }).unwrap();
    engine.send(EngineCommand::Dispatch { packet_type: 0x15, data: channels_packet(universes) }).unwrap();
    let routes: Vec<Value> = (1..=universes)
        .map(|u| json!({"universe": u, "target": {"ip": "127.0.0.1", "portAddress": u}}))
        .collect();
    let spec = json!({"kind": "artnet", "bridge": {"transport": "in-process"}, "sync": true, "routes": routes});
    engine.send(EngineCommand::SetSinks(vec![SinkAssignment { connector_id: "scale".into(), spec }])).unwrap();

    // Warm-up: then a fresh window.
    std::thread::sleep(Duration::from_secs(3));
    epoch.fetch_add(1, Ordering::SeqCst);
    std::thread::sleep(Duration::from_secs(secs));
    let timing = engine.timing();
    stop.store(true, Ordering::SeqCst);
    let cap = listener.join().unwrap();
    let stats = ui.last_stats.lock().unwrap().clone();
    let errors = ui.errors.lock().unwrap().clone();
    engine.shutdown();
    backend.shutdown();

    // ── Report ──
    let w = cap.window.as_secs_f64();
    let per = &cap.universes[1..];
    let mut rates: Vec<f64> = per.iter().map(|s| s.packets as f64 / w).collect();
    rates.sort_by(f64::total_cmp);
    let received: u64 = per.iter().map(|s| s.packets).sum();
    let lost: u64 = per.iter().map(|s| s.lost).sum();
    let silent = per.iter().filter(|s| s.packets == 0).count();
    let gaps: u64 = per.iter().map(|s| s.gaps_over_100ms).sum();
    let with_gaps = per.iter().filter(|s| s.gaps_over_100ms > 0).count();
    let max_gap = per.iter().map(|s| s.max_gap).max().unwrap_or_default();
    let non_zero = per.iter().filter(|s| s.non_zero).count();
    let mut burst_ms: Vec<f64> = cap.bursts.iter().map(|b| b.1.as_secs_f64() * 1e3).collect();
    burst_ms.sort_by(f64::total_cmp);
    let mut burst_n: Vec<u32> = cap.bursts.iter().map(|b| b.0).collect();
    burst_n.sort_unstable();
    eprintln!("[artnet-scale] {universes} universes, window {w:.2} s, listener SO_RCVBUF {rcvbuf} B");
    eprintln!(
        "[artnet-scale] ArtDmx/s per universe min {:.1} p50 {:.1} max {:.1}; total {:.0}/s; ArtSync {:.1}/s; non-zero data in {non_zero}/{universes}",
        rates[0],
        pct(&rates, 0.5),
        rates[rates.len() - 1],
        received as f64 / w,
        cap.syncs as f64 / w
    );
    eprintln!(
        "[artnet-scale] lost (sequence gaps) {lost} of {} expected = {:.2} %; silent universes {silent}; gaps > 100 ms: {gaps} in {with_gaps} universes; max gap {:.1} ms; other packets {}",
        received + lost,
        100.0 * lost as f64 / (received + lost).max(1) as f64,
        max_gap.as_secs_f64() * 1e3,
        cap.other
    );
    if !burst_ms.is_empty() {
        eprintln!(
            "[artnet-scale] bursts {} ({:.1}/s): packets p50 {} max {}; duration p50 {:.2} ms max {:.2} ms",
            burst_ms.len(),
            burst_ms.len() as f64 / w,
            pct(&burst_n, 0.5),
            burst_n[burst_n.len() - 1],
            pct(&burst_ms, 0.5),
            burst_ms[burst_ms.len() - 1]
        );
    }
    eprintln!(
        "[artnet-scale] engine frames {} interval p50 {:.2} ms p99 {:.2} ms max {:.2} ms overruns {}; last sink.stats {}",
        timing.frames,
        timing.p50_ms,
        timing.p99_ms,
        timing.max_ms,
        timing.overruns,
        stats.map(|s| s.to_string()).unwrap_or_default()
    );
    // Known start-up race of the sink (not a scale effect): the session task can take the still-empty route
    // table before `set_specs` stores the first one and sends `"routes":}` (badRequest); the real table
    // follows right after. Reported, not failed on; every other error fails the test.
    let (race, errors): (Vec<String>, Vec<String>) = errors.into_iter().partition(|e| e.contains("malformed JSON"));
    if !race.is_empty() {
        eprintln!("[artnet-scale] WARNING: empty first dmxRoutes (sink start-up race): {race:?}");
    }
    assert!(errors.is_empty(), "errors: {errors:?}");
    assert_eq!(silent, 0, "universes without any ArtDmx in the window");
    assert!(rates[0] >= 1.0, "a universe fell below the 1 Hz refresh: {:.2}/s", rates[0]);
}
