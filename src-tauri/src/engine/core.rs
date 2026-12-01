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
//! (`EffectEngine.replay` in `engine.ts`): packets in first-dispatch order,
//! the latest modifiers packet with its table, tempo, speed. After a panic
//! the runner rebuilds the engine from it ([`EngineCore::rebuild`]).

use rs_engine_core::engine::EffectEngine;
use rs_engine_core::runtime_wasmtime::WasmtimeRuntime;

use super::command::{EngineCommand, MODIFIERS_PACKET_TYPE};
use super::events::{EngineEvent, FailureKind};

/// Base tempo of a new engine (the worker's initial `bpm`).
pub const DEFAULT_BPM: f64 = 120.0;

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
    /// Replay: packets by type in first-dispatch order (like a JS `Map`).
    packets: Vec<(u8, Vec<u8>)>,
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
                self.remember(packet_type, &data);
                if self.engine.dispatch_bin(packet_type, &data) < 0 {
                    // Same wording as the worker: an empty payload is a sender bug.
                    let message = if data.is_empty() {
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
                self.packets.clear();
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

    /// Replaces a broken engine (after a panic) with a fresh one and replays
    /// the cached state, like the main thread after a worker respawn: tempo,
    /// speed, packets in first-dispatch order, then the modifiers packet.
    /// Loaded plugin modules stay compiled in the shared runtime.
    pub fn rebuild(&mut self, now_ms: f64) {
        self.fresh_engine(now_ms);
        self.engine.request_speed(self.speed as f32, (now_ms - self.epoch_ms) as f32);
        for (packet_type, data) in &self.packets {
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

    /// Caches a packet for `rebuild` (replaces the same type in place).
    fn remember(&mut self, packet_type: u8, data: &[u8]) {
        match self.packets.iter_mut().find(|(t, _)| *t == packet_type) {
            Some((_, d)) => *d = data.to_vec(),
            None => self.packets.push((packet_type, data.to_vec())),
        }
    }
}
