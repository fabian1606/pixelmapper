//! The engine thread: clock injection, preview flow control, panic
//! recovery, command floods, and the real engine end to end through the
//! thread (fixture frame via preview).

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::fixtures::{self, Step};
use crate::engine::clock::ManualClock;
use crate::engine::command::EngineCommand;
use crate::engine::core::Frame;
use crate::engine::events::EngineEvent;
use crate::engine::preview::{PreviewGate, PREVIEW_HEADER_BYTES};
use crate::engine::runner::{EngineHandle, Renderer, RunnerConfig, MAX_CONSECUTIVE_PANICS};
use crate::engine::ui::{RecordingChannel, UiOutbox};

// ── Helpers ──────────────────────────────────────────

/// Waits until `f` holds (`secs`).
fn eventually(secs: u64, what: &str, f: impl Fn() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// Decoded preview header fields used by the tests.
struct Preview {
    seq: u32,
    elapsed_ms: f64,
    wall_ms: f64,
    dmx: Vec<u8>,
}

/// Decodes a preview (layout in `preview.rs`).
fn decode(b: &[u8]) -> Preview {
    let u32_at = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap()) as usize;
    let f64_at = |o: usize| f64::from_le_bytes(b[o..o + 8].try_into().unwrap());
    let start = PREVIEW_HEADER_BYTES + 4 * u32_at(44);
    Preview { seq: u32_at(4) as u32, elapsed_ms: f64_at(8), wall_ms: f64_at(16), dmx: b[start..start + u32_at(48)].to_vec() }
}

/// Events of a recording channel as JSON values.
fn events(ch: &RecordingChannel) -> Vec<Value> {
    ch.events.lock().unwrap().iter().map(|j| serde_json::from_str(j).unwrap()).collect()
}

/// A renderer that echoes the clock and panics on request.
struct FakeRenderer {
    /// DMX every frame carries.
    dmx: Vec<u8>,
    panic_ticks: Arc<AtomicU32>,
    panic_rebuild: Arc<AtomicBool>,
    rebuilds: Arc<AtomicU32>,
    applied: Arc<AtomicU32>,
    /// Busy time per applied command, µs (simulates expensive packets).
    apply_cost_us: Arc<AtomicU64>,
}

impl Renderer for FakeRenderer {
    fn apply(&mut self, _cmd: EngineCommand, _now_ms: f64, _events: &mut Vec<EngineEvent>) {
        let until = Instant::now() + Duration::from_micros(self.apply_cost_us.load(Ordering::SeqCst));
        while Instant::now() < until {
            std::hint::spin_loop();
        }
        self.applied.fetch_add(1, Ordering::SeqCst);
    }
    fn tick(&mut self, now_ms: f64) -> Frame<'_> {
        if self.panic_ticks.load(Ordering::SeqCst) > 0 {
            self.panic_ticks.fetch_sub(1, Ordering::SeqCst);
            panic!("boom at {now_ms}");
        }
        Frame { dmx: &self.dmx, elapsed_ms: now_ms, wall_ms: now_ms, ..Frame::default() }
    }
    fn rebuild(&mut self, _now_ms: f64) {
        self.rebuilds.fetch_add(1, Ordering::SeqCst);
        if self.panic_rebuild.load(Ordering::SeqCst) {
            panic!("rebuild failed");
        }
    }
}

/// Knobs of a fake engine thread.
struct Fake {
    handle: EngineHandle,
    channel: Arc<RecordingChannel>,
    panic_ticks: Arc<AtomicU32>,
    panic_rebuild: Arc<AtomicBool>,
    rebuilds: Arc<AtomicU32>,
    applied: Arc<AtomicU32>,
    apply_cost_us: Arc<AtomicU64>,
}

/// Starts a thread around a [`FakeRenderer`] with `config`, subscribed to a recorder.
fn fake(config: RunnerConfig) -> Fake {
    let panic_ticks = Arc::new(AtomicU32::new(0));
    let panic_rebuild = Arc::new(AtomicBool::new(false));
    let rebuilds = Arc::new(AtomicU32::new(0));
    let applied = Arc::new(AtomicU32::new(0));
    let apply_cost_us = Arc::new(AtomicU64::new(0));
    let r = FakeRenderer {
        dmx: vec![1; 512],
        panic_ticks: panic_ticks.clone(),
        panic_rebuild: panic_rebuild.clone(),
        rebuilds: rebuilds.clone(),
        applied: applied.clone(),
        apply_cost_us: apply_cost_us.clone(),
    };
    let handle = EngineHandle::spawn_with(config, UiOutbox::start(), move || r).expect("spawn");
    let channel = Arc::new(RecordingChannel::default());
    handle.send(EngineCommand::Subscribe(channel.clone())).unwrap();
    Fake { handle, channel, panic_ticks, panic_rebuild, rebuilds, applied, apply_cost_us }
}

// ── Tests ────────────────────────────────────────────

#[test]
fn frames_use_the_injected_clock() {
    let clock = ManualClock::new(5_000.0);
    let gate = PreviewGate::new(Duration::ZERO, 1000, Duration::from_secs(10));
    let f = fake(RunnerConfig { clock: Arc::new(clock.clone()), preview_gate: gate, ..RunnerConfig::default() });
    eventually(2, "a preview", || !f.channel.previews.lock().unwrap().is_empty());
    clock.set(7_250.0);
    eventually(2, "a preview at the new time", || f.channel.previews.lock().unwrap().iter().any(|p| decode(p).wall_ms == 7_250.0));
    let previews = f.channel.previews.lock().unwrap().clone();
    // Every frame carries exactly one of the two injected times, never anything else.
    assert!(previews.iter().map(|p| decode(p).elapsed_ms).all(|t| t == 5_000.0 || t == 7_250.0));
    let seqs: Vec<u32> = previews.iter().map(|p| decode(p).seq).collect();
    assert!(seqs.windows(2).all(|w| w[1] == w[0] + 1), "consecutive sequence numbers");
    f.handle.shutdown();
}

#[test]
fn previews_are_dropped_not_queued_while_the_ui_does_not_ack() {
    let f = fake(RunnerConfig::default());
    std::thread::sleep(Duration::from_millis(300));
    // ~18 frames rendered, but without acks only the credit (2) went out.
    let sent = f.channel.previews.lock().unwrap().len();
    assert_eq!(sent, 2, "previews in flight without acks");
    // The UI catches up: acking the newest one restores the credits.
    let newest = decode(f.channel.previews.lock().unwrap().last().unwrap()).seq;
    f.handle.send(EngineCommand::PreviewAck(newest)).unwrap();
    eventually(2, "previews after the ack", || f.channel.previews.lock().unwrap().len() == 4);
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(f.channel.previews.lock().unwrap().len(), 4, "again capped at the credit");
    // An acking UI gets every display frame (~60/s).
    let acker_stop = Arc::new(AtomicBool::new(false));
    let (ch, tx, stop) = (f.channel.clone(), f.handle.sender(), acker_stop.clone());
    let acker = std::thread::spawn(move || {
        while !stop.load(Ordering::SeqCst) {
            if let Some(p) = ch.previews.lock().unwrap().last() {
                let _ = tx.send(EngineCommand::PreviewAck(decode(p).seq));
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    });
    let before = f.channel.previews.lock().unwrap().len();
    std::thread::sleep(Duration::from_millis(1000));
    let rate = f.channel.previews.lock().unwrap().len() - before;
    acker_stop.store(true, Ordering::SeqCst);
    acker.join().unwrap();
    eprintln!("[engine-preview] acking UI: {rate} previews/s");
    assert!((50..=64).contains(&rate), "preview rate {rate}/s");
    f.handle.shutdown();
}

#[test]
fn a_render_panic_is_reported_and_the_engine_rebuilt() {
    let f = fake(RunnerConfig::default());
    eventually(2, "first preview", || !f.channel.previews.lock().unwrap().is_empty());
    f.panic_ticks.store(1, Ordering::SeqCst);
    eventually(2, "respawn event", || events(&f.channel).iter().any(|e| e["type"] == "engine.respawned"));
    let ev = events(&f.channel);
    let failed = ev.iter().find(|e| e["type"] == "engine.failed").expect("engine.failed");
    assert_eq!(failed["failure"]["kind"], "render");
    assert_eq!(failed["failure"]["fatal"], false);
    assert!(failed["failure"]["message"].as_str().unwrap().contains("boom"));
    assert_eq!(f.rebuilds.load(Ordering::SeqCst), 1);
    // Keeps rendering afterwards (the UI acks to get more previews).
    let n = f.channel.previews.lock().unwrap().len();
    let seq = decode(f.channel.previews.lock().unwrap().last().unwrap()).seq;
    f.handle.send(EngineCommand::PreviewAck(seq)).unwrap();
    eventually(2, "previews after the panic", || f.channel.previews.lock().unwrap().len() > n);
    f.handle.shutdown();
}

#[test]
fn repeated_panics_halt_rendering_until_new_state_arrives() {
    let f = fake(RunnerConfig { preview_gate: PreviewGate::new(Duration::ZERO, 100_000, Duration::from_secs(10)), ..RunnerConfig::default() });
    eventually(2, "first preview", || !f.channel.previews.lock().unwrap().is_empty());
    f.panic_ticks.store(1_000, Ordering::SeqCst);
    eventually(2, "halt", || events(&f.channel).iter().any(|e| e["failure"]["message"].as_str().is_some_and(|m| m.contains("stopped rendering"))));
    let left = f.panic_ticks.load(Ordering::SeqCst);
    assert_eq!(1_000 - left, MAX_CONSECUTIVE_PANICS, "no render attempts while halted");
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(f.panic_ticks.load(Ordering::SeqCst), left, "still halted");
    // The same panic message is reported once.
    let boom = events(&f.channel).iter().filter(|e| e["failure"]["message"].as_str().is_some_and(|m| m.contains("boom"))).count();
    assert!(boom <= MAX_CONSECUTIVE_PANICS as usize);
    // New state: rendering resumes.
    f.panic_ticks.store(0, Ordering::SeqCst);
    let n = f.channel.previews.lock().unwrap().len();
    f.handle.send(EngineCommand::SetBpm(100.0)).unwrap();
    eventually(2, "previews after new state", || f.channel.previews.lock().unwrap().len() > n);
    f.handle.shutdown();
}

#[test]
fn a_failing_rebuild_halts_instead_of_looping() {
    let f = fake(RunnerConfig::default());
    eventually(2, "first preview", || !f.channel.previews.lock().unwrap().is_empty());
    f.panic_rebuild.store(true, Ordering::SeqCst);
    f.panic_ticks.store(1, Ordering::SeqCst);
    eventually(2, "rebuild failure", || events(&f.channel).iter().any(|e| e["failure"]["message"].as_str().is_some_and(|m| m.contains("rebuild panicked"))));
    assert_eq!(f.rebuilds.load(Ordering::SeqCst), 1);
    f.handle.shutdown();
}

#[test]
fn a_command_flood_does_not_delay_frames() {
    let f = fake(RunnerConfig { preview_gate: PreviewGate::new(Duration::ZERO, 100_000, Duration::from_secs(10)), ..RunnerConfig::default() });
    eventually(2, "first preview", || !f.channel.previews.lock().unwrap().is_empty());
    // Each command costs 50 µs: the engine can apply ~80 per frame, the flood brings ~20 000/s.
    f.apply_cost_us.store(50, Ordering::SeqCst);
    let stop = Arc::new(AtomicBool::new(false));
    let hammers: Vec<_> = (0..4)
        .map(|_| {
            let (tx, stop) = (f.handle.sender(), stop.clone());
            std::thread::spawn(move || {
                let mut n = 0u64;
                while !stop.load(Ordering::SeqCst) {
                    // Alternating types: nothing coalesces, every command costs.
                    for i in 0..5u8 {
                        let _ = tx.send(EngineCommand::Dispatch { packet_type: 0x18 + i % 2, data: vec![0; 64] });
                        n += 1;
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
                n
            })
        })
        .collect();
    std::thread::sleep(Duration::from_millis(1500));
    stop.store(true, Ordering::SeqCst);
    let sent: u64 = hammers.into_iter().map(|h| h.join().unwrap()).sum();
    let timing = f.handle.timing();
    eprintln!(
        "[engine-flood] {sent} commands queued, {} applied; frame interval p50 {:.2} ms p99 {:.2} ms max {:.2} ms",
        f.applied.load(Ordering::SeqCst),
        timing.p50_ms,
        timing.p99_ms,
        timing.max_ms
    );
    assert!(timing.p99_ms < 22.0, "p99 frame interval {} ms under a command flood", timing.p99_ms);
    drop(f);
}

/// The real engine through the thread: a fixture's packets via commands,
/// clock frozen at a fixture frame → the preview carries that frame's DMX.
#[test]
fn engine_thread_renders_fixture_frames() {
    let path = fixtures::fixture_paths().into_iter().next().expect("fixture");
    let fx = fixtures::load(&path);
    let clock = ManualClock::new(0.0);
    let handle = EngineHandle::spawn(RunnerConfig { clock: Arc::new(clock.clone()), preview_gate: PreviewGate::new(Duration::ZERO, 1_000_000, Duration::from_secs(10)), ..RunnerConfig::default() }).expect("engine");
    let channel = Arc::new(RecordingChannel::default());
    handle.send(EngineCommand::Subscribe(channel.clone())).unwrap();
    let mut target = None;
    for step in fx.steps {
        match step {
            Step::Commands(cmds) => cmds.into_iter().for_each(|c| handle.send(c).unwrap()),
            Step::Render { time_ms, dmx } => target = Some((time_ms, dmx)),
        }
    }
    let (t, expected) = target.expect("render step");
    clock.set(t);
    let got: Arc<Mutex<Option<Vec<u8>>>> = Arc::default();
    eventually(5, "the fixture frame", || {
        let found = channel.previews.lock().unwrap().iter().map(|p| decode(p)).find(|p| p.elapsed_ms == t).map(|p| p.dmx);
        *got.lock().unwrap() = found.clone();
        found.is_some()
    });
    // Once all queued commands are applied (plugin compiles can take a while
    // on a loaded machine), the newest frame at `t` is the fixture frame.
    let newest = || channel.previews.lock().unwrap().iter().rev().map(|p| decode(p)).find(|p| p.elapsed_ms == t).unwrap().dmx;
    let end = Instant::now() + Duration::from_secs(10);
    while newest() != expected && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(newest(), expected, "{}: frame at t = {t} ms", fx.name);
    assert!(events(&channel).iter().all(|e| e["type"] != "engine.failed" && e["type"] != "plugin-error"), "{:?}", events(&channel));
    handle.shutdown();
}

// ── Layout jobs ──────────────────────────────────────

/// Layout 0x14 payload: `strips` RGB strips of 170 pixels (one universe each), at height `z`.
fn big_layout(strips: u32, z: f32) -> Vec<u8> {
    let mut b = Vec::new();
    b.extend(12.0f32.to_le_bytes());
    b.extend(strips.to_le_bytes());
    for g in 0..strips {
        b.extend([g, 0x1000 + g, 510].iter().flat_map(|v| v.to_le_bytes()));
        for c in 0..510u32 {
            b.extend((g * 512 + c).to_le_bytes());
            b.push((c % 3) as u8);
            for v in [(c / 3) as f32 / 170.0, g as f32 / strips as f32, z] {
                b.extend(v.to_le_bytes());
            }
            b.push(1);
            b.extend(u32::MAX.to_le_bytes());
            b.extend(u32::MAX.to_le_bytes());
            b.extend([0u8, 255]);
            b.extend((c / 3).to_le_bytes());
        }
    }
    b
}

/// Channels 0x15 payload: universe `g` of `strips` at a static `value(g)`.
fn strip_values(strips: u32, value: impl Fn(u32) -> f32) -> Vec<u8> {
    let mut b = Vec::new();
    b.extend(strips.to_le_bytes());
    for g in 0..strips {
        b.extend(510u32.to_le_bytes());
        b.extend((0..510u32).flat_map(|c| (g * 512 + c).to_le_bytes()));
        // 1 step, active 0, not playing, two time speeds, the value, loop, no cycle, no lengths.
        b.extend([1u8, 0, 0]);
        for _ in 0..2 {
            b.push(0);
            b.extend([500.0f32, 1.0, 0.0].iter().flat_map(|v| v.to_le_bytes()));
        }
        b.extend(value(g).to_le_bytes());
        b.push(0);
        b.extend(0.0f32.to_le_bytes());
        b.push(0);
        // v4 (ABI 13): the chaser's own steps section (0 = none).
        b.extend(0.0f32.to_le_bytes());
    }
    b
}

/// A large layout goes through a layout job: the commands behind it apply
/// after its install, in order, and the output matches the direct engine.
#[test]
fn a_large_layout_is_built_off_the_engine_thread_in_order() {
    const STRIPS: u32 = 80; // 40,800 channels, ~1.3 MB layout packet
    let layout = big_layout(STRIPS, 0.0);
    assert!(layout.len() >= crate::engine::core::LAYOUT_JOB_MIN_BYTES);
    let clock = ManualClock::new(0.0);
    let handle = EngineHandle::spawn(RunnerConfig { clock: Arc::new(clock.clone()), preview_gate: PreviewGate::new(Duration::ZERO, 1_000_000, Duration::from_secs(10)), ..RunnerConfig::default() }).expect("engine");
    let channel = Arc::new(RecordingChannel::default());
    handle.send(EngineCommand::Subscribe(channel.clone())).unwrap();
    // Layout (job), values, a second layout (job again: moved up), new values.
    handle.send(EngineCommand::Dispatch { packet_type: 0x14, data: layout }).unwrap();
    handle.send(EngineCommand::Dispatch { packet_type: 0x15, data: strip_values(STRIPS, |g| (g % 200) as f32 + 10.0) }).unwrap();
    handle.send(EngineCommand::Dispatch { packet_type: 0x14, data: big_layout(STRIPS, 0.5) }).unwrap();
    handle.send(EngineCommand::Dispatch { packet_type: 0x1B, data: strip_values(1, |_| 7.0) }).unwrap();
    // Expected: the direct engine with the same packets.
    let mut direct = crate::engine::core::EngineCore::new(rs_engine_core::runtime_wasmtime::WasmtimeRuntime::new().unwrap(), 0.0);
    let mut ev = Vec::new();
    for (t, d) in [(0x14, big_layout(STRIPS, 0.0)), (0x15, strip_values(STRIPS, |g| (g % 200) as f32 + 10.0)), (0x14, big_layout(STRIPS, 0.5)), (0x1B, strip_values(1, |_| 7.0))] {
        direct.apply(EngineCommand::Dispatch { packet_type: t, data: d }, 0.0, &mut ev);
    }
    assert!(ev.is_empty());
    let expected = direct.tick(100.0).dmx.to_vec();
    assert_eq!(expected[0], 7, "the last channel delta");
    assert_eq!(expected[512 * 5], 15);
    clock.set(100.0);
    eventually(10, "the frame after both jobs", || channel.previews.lock().unwrap().iter().rev().take(1).any(|p| decode(p).dmx == expected));
    assert!(events(&channel).iter().all(|e| e["type"] != "engine.failed"), "{:?}", events(&channel));
    handle.shutdown();
}
