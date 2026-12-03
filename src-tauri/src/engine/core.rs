//! The engine state machine of the native host: the native twin of
//! `app/utils/engine/engine-worker.ts` (message handling + `renderFrame`).
//!
//! [`EngineCore`] owns one `EffectEngine` on the wasmtime plugin runtime and
//! applies the worker's messages to it. [`EngineCore::tick`] renders one
//! frame for a given wall clock exactly like the worker's `renderFrame`:
//! `set_bpm_at` → `set_wall_clock` → `render(elapsed, delta)` → final DMX,
//! tempo layers and requested signature tuples. It has no thread and no
//! timer, so tests drive it with exact times.
//!
//! It also keeps the replay state the main thread keeps for a worker respawn
//! (`PacketReplay` in `packet-replay.ts`): full packets in first-dispatch
//! order, then the delta packets (0x1B, 0x1C; ABI 12) in arrival order — a
//! full packet of a delta's base type (0x15, 0x14) drops that base's logged
//! deltas — plus the latest modifiers packet with its table, tempo, speed.
//! After a panic the runner rebuilds the engine from it ([`EngineCore::rebuild`]).

use std::any::Any;
use std::sync::Arc;

use rs_engine_core::engine::{par, EffectEngine, PreparedLayout};
use rs_engine_core::runtime_wasmtime::WasmtimeRuntime;

use super::command::{delta_base, EngineCommand, MODIFIERS_PACKET_TYPE};
use super::events::{EngineEvent, FailureKind};

/// Base tempo of a new engine (the worker's initial `bpm`).
pub const DEFAULT_BPM: f64 = 120.0;

/// Layout packets of at least this size (~32k channels) are built off the
/// engine thread as a layout job (`EngineCore::stage`); smaller ones apply
/// directly.
pub const LAYOUT_JOB_MIN_BYTES: usize = 1 << 20;

/// Layout packet type (`TYPE_LAYOUT_BIN`).
const LAYOUT_PACKET_TYPE: u8 = 0x14;

/// Work a command hands to another thread; its result goes back to the
/// renderer's `finish` on the engine thread.
pub type BackgroundJob = Box<dyn FnOnce() -> Box<dyn Any + Send> + Send>;

/// Tempo layers of a rendered frame (`FrameClock` in `engine-host.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct FrameClock {
    /// Effective beats since the epoch.
    pub beat_time: f32,
    /// Base beats since the epoch (the music).
    pub base_beat: f32,
    /// Wall time scaled by the multiplier, ms.
    pub speed_time_ms: f32,
    /// Active speed multiplier.
    pub speed: f32,
}

/// One rendered frame, borrowed from the renderer until its next tick.
/// `dmx` is the engine's own output buffer (no per-tick copy); sinks and
/// the preview encoder read it in place.
#[derive(Debug, Clone, Copy, Default)]
pub struct Frame<'a> {
    /// Final DMX of all universes (overrides + highlight applied).
    pub dmx: &'a [u8],
    /// Engine clock, ms since the epoch.
    pub elapsed_ms: f64,
    /// Wall clock of the frame (`Date.now()`).
    pub wall_ms: f64,
    /// Tempo layers.
    pub clock: FrameClock,
    /// Generation of the signature request the values answer.
    pub signature_generation: u32,
    /// 3 f32 per requested (group, signature) pair; `None` without requests.
    pub signatures: Option<&'a [f32]>,
}

/// Engine + plugin runtime + the worker's per-engine state.
pub struct EngineCore {
    runtime: WasmtimeRuntime,
    engine: EffectEngine,
    /// Base tempo (the music); the multiplier is applied in the engine.
    bpm: f64,
    /// Last requested speed multiplier (replayed after a rebuild).
    speed: f64,
    /// Clock epoch, wall-clock ms.
    epoch_ms: f64,
    /// Wall clock of the previous frame (delta).
    last_ms: f64,
    signature_requests: Vec<u32>,
    signature_generation: u32,
    /// Replay: full packets by type in first-dispatch order (like a JS `Map`).
    /// Shared with a running layout job (no copy of a 30 MB packet).
    packets: Vec<(u8, Arc<Vec<u8>>)>,
    /// Replay: delta packets since the last full packet of their base, in arrival order.
    deltas: Vec<(u8, Arc<Vec<u8>>)>,
    /// Replay: latest modifiers packet and its plugin table.
    modifiers: Option<(Vec<u8>, Vec<String>)>,
    /// Signature values of the last frame (buffer reused between frames).
    signature_values: Vec<f32>,
    /// Generation the last answered values belong to (kept while nothing is requested).
    answered_generation: u32,
}

impl EngineCore {
    /// A fresh engine at wall clock `now_ms` (epoch = now, like the worker's start).
    pub fn new(runtime: WasmtimeRuntime, now_ms: f64) -> Self {
        let mut engine = EffectEngine::with_runtime(Box::new(runtime.clone()));
        engine.reset_clock(DEFAULT_BPM as f32);
        Self {
            runtime,
            engine,
            bpm: DEFAULT_BPM,
            speed: 1.0,
            epoch_ms: now_ms,
            last_ms: now_ms,
            signature_requests: Vec::new(),
            signature_generation: 0,
            packets: Vec::new(),
            deltas: Vec::new(),
            modifiers: None,
            signature_values: Vec::new(),
            answered_generation: 0,
        }
    }

    /// Applies one engine message at wall clock `now_ms`; failures go to `events`.
    /// Host commands (sinks, subscription, acks, shutdown) are ignored here.
    pub fn apply(&mut self, cmd: EngineCommand, now_ms: f64, events: &mut Vec<EngineEvent>) {
        match cmd {
            EngineCommand::Dispatch { packet_type, data } => {
                // Cached first (a packet that panics the engine is replayed
                // by the rebuild too), then dispatched from the cache: no copy.
                let empty = data.is_empty();
                let data = self.remember(packet_type, Arc::new(data));
                if self.engine.dispatch_bin(packet_type, &data) < 0 {
                    // Same wording as the worker: an empty payload is a sender bug.
                    let message = if empty {
                        format!("Engine received an empty packet 0x{packet_type:x} (packet was never built).")
                    } else {
                        format!("Engine rejected packet 0x{packet_type:x} (format mismatch?).")
                    };
                    events.push(EngineEvent::failed(FailureKind::Dispatch, message, false));
                }
            }
            EngineCommand::SyncModifiers { packet, plugins } => {
                self.runtime.set_table(&plugins);
                if self.engine.dispatch_bin(MODIFIERS_PACKET_TYPE, &packet) < 0 {
                    events.push(EngineEvent::failed(FailureKind::Dispatch, "Engine rejected the modifiers packet (format mismatch?).", false));
                }
                self.modifiers = Some((packet, plugins));
            }
            EngineCommand::LoadPlugin { hash, wasm } => {
                // A compile failure is reported by the runtime's event sink (`plugin-error`, instance −1).
                if self.runtime.load(&hash, &wasm).is_ok() {
                    self.engine.retry_disabled();
                }
            }
            EngineCommand::UnloadPlugin { hash } => self.runtime.unload(&hash),
            EngineCommand::SuspendPlugins { hashes } => {
                self.runtime.set_suspended(&hashes);
                self.engine.retry_disabled();
            }
            EngineCommand::SetBpm(bpm) => self.bpm = bpm,
            EngineCommand::SetEpoch(epoch) => {
                self.epoch_ms = epoch;
                self.last_ms = now_ms;
                // New epoch → the beat clock restarts at the current tempo.
                self.engine.reset_clock(self.bpm as f32);
            }
            EngineCommand::SetSpeed(speed) => {
                self.speed = speed;
                self.engine.request_speed(speed as f32, (now_ms - self.epoch_ms) as f32);
            }
            EngineCommand::AlignBeat(tap_ms) => {
                self.engine.align_beat((tap_ms - self.epoch_ms) as f32, (now_ms - self.epoch_ms) as f32);
            }
            EngineCommand::RequestSignatures { requests, generation } => {
                self.signature_requests = requests;
                self.signature_generation = generation;
            }
            EngineCommand::Reset => {
                par::drop_in_background((std::mem::take(&mut self.packets), std::mem::take(&mut self.deltas)));
                self.modifiers = None;
                self.fresh_engine(now_ms);
            }
            EngineCommand::SetSinks(_)
            | EngineCommand::Subscribe(_)
            | EngineCommand::Unsubscribe
            | EngineCommand::PreviewAck(_)
            | EngineCommand::Shutdown => {}
        }
    }

    /// Starts `cmd` as a background job when it is a large layout packet
    /// (the packet is cached for replay now; frames keep rendering the
    /// complete old layout until `finish` installs the new one); every
    /// other command comes back unchanged. The job runs on the engine's
    /// background pool and also builds the first frame's caches.
    pub fn stage(&mut self, cmd: EngineCommand) -> Result<BackgroundJob, EngineCommand> {
        match cmd {
            EngineCommand::Dispatch { packet_type: LAYOUT_PACKET_TYPE, data } if data.len() >= LAYOUT_JOB_MIN_BYTES => {
                let data = self.remember(LAYOUT_PACKET_TYPE, Arc::new(data));
                let job = self.engine.layout_job(data, true);
                Ok(Box::new(move || Box::new(par::background(|| job.build())) as Box<dyn Any + Send>))
            }
            other => Err(other),
        }
    }

    /// Installs the result of a job from `stage` (a packet that did not
    /// parse is reported like a rejected dispatch).
    pub fn finish(&mut self, result: Box<dyn Any + Send>, events: &mut Vec<EngineEvent>) {
        match result.downcast::<Option<PreparedLayout>>().map(|r| *r) {
            Ok(Some(prepared)) => {
                self.engine.install_layout(prepared);
            }
            Ok(None) => events.push(EngineEvent::failed(FailureKind::Dispatch, format!("Engine rejected packet 0x{LAYOUT_PACKET_TYPE:x} (format mismatch?)."), false)),
            Err(_) => events.push(EngineEvent::failed(FailureKind::Dispatch, "Engine got an unknown background result.", false)),
        }
    }

    /// Renders one frame at wall clock `now_ms` (the worker's `renderFrame`).
    /// The returned frame borrows the engine's DMX buffer (no copy).
    pub fn tick(&mut self, now_ms: f64) -> Frame<'_> {
        let elapsed = now_ms - self.epoch_ms;
        let delta = now_ms - self.last_ms;
        self.last_ms = now_ms;
        let e = elapsed as f32;
        // Tempo changes are recorded on the beat clock at the current clock time.
        self.engine.set_bpm_at(self.bpm as f32, e);
        // Wall clock for the output layers (highlight blink phase, ADR 0005 D1).
        self.engine.set_wall_clock(now_ms);
        self.engine.render(e, delta as f32);

        let clock = FrameClock {
            beat_time: self.engine.beat_time(e),
            base_beat: self.engine.base_beat_time(e),
            speed_time_ms: self.engine.speed_time(e),
            speed: self.engine.speed(),
        };
        let signatures = if self.signature_requests.is_empty() {
            None
        } else {
            self.engine.read_signatures(&self.signature_requests, &mut self.signature_values);
            self.answered_generation = self.signature_generation;
            Some(self.signature_values.as_slice())
        };
        Frame {
            dmx: &self.engine.dmx_buffer,
            elapsed_ms: elapsed,
            wall_ms: now_ms,
            clock,
            signature_generation: self.answered_generation,
            signatures,
        }
    }

    /// The engine's stage split of the last rendered frame.
    pub fn stage_times(&self) -> rs_engine_core::engine::StageTimes {
        self.engine.stage_times
    }

    /// Replaces a broken engine (after a panic) with a fresh one and replays
    /// the cached state, like the main thread after a worker respawn: tempo,
    /// speed, full packets in first-dispatch order, the deltas in arrival
    /// order, then the modifiers packet.
    /// Loaded plugin modules stay compiled in the shared runtime.
    pub fn rebuild(&mut self, now_ms: f64) {
        self.fresh_engine(now_ms);
        self.engine.request_speed(self.speed as f32, (now_ms - self.epoch_ms) as f32);
        for (packet_type, data) in self.packets.iter().chain(&self.deltas) {
            self.engine.dispatch_bin(*packet_type, data);
        }
        if let Some((packet, plugins)) = &self.modifiers {
            self.runtime.set_table(plugins);
            self.engine.dispatch_bin(MODIFIERS_PACKET_TYPE, packet);
        }
    }

    /// New `EffectEngine` on the same runtime with the clock restarted (`reset`).
    fn fresh_engine(&mut self, now_ms: f64) {
        self.engine = EffectEngine::with_runtime(Box::new(self.runtime.clone()));
        self.engine.reset_clock(self.bpm as f32);
        self.last_ms = now_ms;
    }

    /// Caches a packet for `rebuild` and returns it: a delta is appended to
    /// the log; a full packet replaces the same type in place and drops the
    /// logged deltas it supersedes. The replaced packet (tens of MB at 1M
    /// channels) is freed on a pool thread, not on the engine thread.
    fn remember(&mut self, packet_type: u8, data: Arc<Vec<u8>>) -> Arc<Vec<u8>> {
        if delta_base(packet_type).is_some() {
            self.deltas.push((packet_type, Arc::clone(&data)));
            return data;
        }
        match self.packets.iter_mut().find(|(t, _)| *t == packet_type) {
            Some((_, d)) => par::drop_in_background(std::mem::replace(d, Arc::clone(&data))),
            None => self.packets.push((packet_type, Arc::clone(&data))),
        }
        let dropped: Vec<(u8, Arc<Vec<u8>>)> = self.deltas.extract_if(.., |(t, _)| delta_base(*t) == Some(packet_type)).collect();
        par::drop_later(dropped);
        data
    }

    /// Cached packets in replay order: (type, payload) (tests).
    #[cfg(test)]
    pub fn replay_packets(&self) -> Vec<(u8, Vec<u8>)> {
        self.packets.iter().chain(&self.deltas).map(|(t, d)| (*t, d.to_vec())).collect()
    }
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// Layout 0x14 payload: one fixture, three 8-bit RGB channels (DMX 0–2) at `x`.
    fn layout(x: f32) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend(12.0f32.to_le_bytes());
        b.extend([1u32, 0, 0x1234, 3].iter().flat_map(|v| v.to_le_bytes()));
        for dmx in 0u32..3 {
            b.extend(dmx.to_le_bytes());
            b.push(dmx as u8); // RED, GREEN, BLUE
            for v in [x, 0.5, 0.0] {
                b.extend(v.to_le_bytes());
            }
            b.push(1);
            b.extend(u32::MAX.to_le_bytes());
            b.extend(u32::MAX.to_le_bytes());
            b.extend([0u8, 255]);
            b.extend(0u32.to_le_bytes());
        }
        b
    }

    /// Channels 0x15 / 0x1B payload: static `value` on `dmx`.
    fn channels(dmx: &[u32], value: f32) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend(1u32.to_le_bytes());
        b.extend((dmx.len() as u32).to_le_bytes());
        b.extend(dmx.iter().flat_map(|d| d.to_le_bytes()));
        // 1 step, active 0, not playing, two time speeds, the value, loop, no cycle, no lengths.
        b.extend([1u8, 0, 0]);
        for _ in 0..2 {
            b.push(0);
            b.extend([500.0f32, 1.0, 0.0].iter().flat_map(|v| v.to_le_bytes()));
        }
        b.extend(value.to_le_bytes());
        b.push(0);
        b.extend(0.0f32.to_le_bytes());
        b.push(0);
        // v4 (ABI 13): the chaser's own steps section (0 = none).
        b.extend(0.0f32.to_le_bytes());
        b
    }

    /// Layout delta 0x1C payload: the fixture's three channels at `x`.
    fn layout_delta(x: f32) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend([1u32, 0, 3].iter().flat_map(|v| v.to_le_bytes()));
        for _ in 0..3 {
            b.extend([x, 0.5, 0.0].iter().flat_map(|v| v.to_le_bytes()));
        }
        b
    }

    fn dispatch(core: &mut EngineCore, packet_type: u8, data: Vec<u8>) {
        let mut events = Vec::new();
        core.apply(EngineCommand::Dispatch { packet_type, data }, 0.0, &mut events);
        assert!(events.is_empty(), "0x{packet_type:x} rejected: {events:?}");
    }

    #[test]
    fn rebuild_replays_full_packets_then_deltas() {
        let mut core = EngineCore::new(WasmtimeRuntime::new().expect("runtime"), 0.0);
        dispatch(&mut core, 0x14, layout(0.2));
        dispatch(&mut core, 0x15, channels(&[0, 1, 2], 100.0));
        dispatch(&mut core, 0x1B, channels(&[1], 200.0));
        dispatch(&mut core, 0x1C, layout_delta(0.4));
        dispatch(&mut core, 0x1B, channels(&[2], 50.0));
        let types = |c: &EngineCore| c.replay_packets().iter().map(|p| p.0).collect::<Vec<_>>();
        assert_eq!(types(&core), vec![0x14, 0x15, 0x1B, 0x1C, 0x1B]);
        let before = core.tick(16.0).dmx[..3].to_vec();
        assert_eq!(before, vec![100, 200, 50]);
        core.rebuild(16.0);
        assert_eq!(core.tick(32.0).dmx[..3].to_vec(), before, "rebuilt engine has the deltas");

        // A full layout drops the layout deltas, a full channels packet the channel deltas.
        dispatch(&mut core, 0x14, layout(0.3));
        assert_eq!(types(&core), vec![0x14, 0x15, 0x1B, 0x1B]);
        dispatch(&mut core, 0x15, channels(&[0, 1, 2], 10.0));
        assert_eq!(types(&core), vec![0x14, 0x15]);
        core.rebuild(48.0);
        assert_eq!(core.tick(64.0).dmx[..3].to_vec(), vec![10, 10, 10]);

        let mut events = Vec::new();
        core.apply(EngineCommand::Reset, 64.0, &mut events);
        assert!(core.replay_packets().is_empty());
    }
}
