//! The engine thread (ADR 0005 D6).
//!
//! One dedicated thread owns the engine and its sinks. Per frame, on an
//! absolute deadline (`timer.rs`):
//!
//! 1. apply queued commands (at most [`DRAIN_BUDGET`] of work, the rest
//!    waits for the next frame so a flood of packets cannot delay output);
//! 2. render the frame (`EngineCore::tick`) inside `catch_unwind`;
//! 3. hand the final DMX to every sink (non-blocking);
//! 4. maybe send a preview (flow-controlled, `preview.rs`);
//! 5. `sink.stats` once per second; hold the App Nap opt-out while sinks run.
//!
//! **Panics** (an engine bug, never a plugin: plugins trap inside wasmtime)
//! are reported once per message as `engine.failed` (non-fatal); the engine
//! is rebuilt from its replay cache (`engine.respawned`). After
//! [`MAX_CONSECUTIVE_PANICS`] failed frames in a row it stops rendering
//! until the next engine command (new packets, reset), so a deterministic
//! crash does not loop at 60 Hz. Sinks keep their last frame (the bridge
//! refreshes it every second).

use std::any::Any;
use std::collections::{HashSet, VecDeque};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use rs_engine_core::engine::par;
use rs_engine_core::runtime_wasmtime::WasmtimeRuntime;

use super::activity::{configure_engine_pools, raise_thread_priority, OutputActivity};
use super::clock::{SystemClock, WallClock};
use super::command::{EngineCommand, EFFECTS_PACKET_TYPE};
use super::core::{BackgroundJob, EngineCore, Frame};
use super::events::{EngineEvent, FailureKind};
use super::pool_governor::{PoolChange, PoolGovernor};
use super::preview::{encode_preview, PreviewGate};
use super::sinks::{ArtNetLink, Emit, SerialResolver, SinkEnv, SinkSet};
use super::stages::{us_since, StageReport, TickSample, TickStages, CMD_JOB_INSTALL, CMD_MODIFIERS, CMD_OTHER};
use super::timer::{FrameTimer, TimingReport, TimingStats, COMPUTATION_BUDGET, FRAME_PERIOD, SPIN_MARGIN};
use super::ui::UiOutbox;

/// Most time per frame spent applying commands.
pub const DRAIN_BUDGET: Duration = Duration::from_millis(4);
/// Failed frames in a row before rendering pauses until new state arrives.
pub const MAX_CONSECUTIVE_PANICS: u32 = 3;

// ── Renderer seam ────────────────────────────────────

/// What the thread drives: the engine core in the app, a fake in tests.
pub trait Renderer {
    /// Applies an engine command; failures go to `events`.
    fn apply(&mut self, cmd: EngineCommand, now_ms: f64, events: &mut Vec<EngineEvent>);
    /// Renders one frame; it borrows the renderer's buffers until the next call.
    fn tick(&mut self, now_ms: f64) -> Frame<'_>;
    /// Replaces broken state after a panic (replays the cached packets).
    fn rebuild(&mut self, now_ms: f64);
    /// Hands an expensive command to another thread (`Ok`), or returns it
    /// to be applied directly (`Err`, the default).
    fn stage(&mut self, cmd: EngineCommand) -> Result<BackgroundJob, EngineCommand> {
        Err(cmd)
    }
    /// Applies the result of a job from `stage`.
    fn finish(&mut self, result: Box<dyn Any + Send>, now_ms: f64, events: &mut Vec<EngineEvent>) {
        let _ = (result, now_ms, events);
    }
    /// The engine's own stage split of the last tick (stage timings).
    fn stage_times(&self) -> Option<rs_engine_core::engine::StageTimes> {
        None
    }
}

impl Renderer for EngineCore {
    fn apply(&mut self, cmd: EngineCommand, now_ms: f64, events: &mut Vec<EngineEvent>) {
        EngineCore::apply(self, cmd, now_ms, events)
    }
    fn tick(&mut self, now_ms: f64) -> Frame<'_> {
        EngineCore::tick(self, now_ms)
    }
    fn rebuild(&mut self, now_ms: f64) {
        EngineCore::rebuild(self, now_ms)
    }
    fn stage(&mut self, cmd: EngineCommand) -> Result<BackgroundJob, EngineCommand> {
        EngineCore::stage(self, cmd)
    }
    fn finish(&mut self, result: Box<dyn Any + Send>, _now_ms: f64, events: &mut Vec<EngineEvent>) {
        EngineCore::finish(self, result, events)
    }
    fn stage_times(&self) -> Option<rs_engine_core::engine::StageTimes> {
        Some(EngineCore::stage_times(self))
    }
}

// ── Configuration ────────────────────────────────────

/// Engine thread settings (defaults = production).
#[derive(Clone)]
pub struct RunnerConfig {
    /// Frame period.
    pub frame_period: Duration,
    /// Spin margin before each deadline.
    pub spin: Duration,
    /// Wall clock for the engine (injectable).
    pub clock: Arc<dyn WallClock>,
    /// The in-process Art-Net bridge, if any.
    pub artnet: Option<Arc<dyn ArtNetLink>>,
    /// Native serial ports for `serial-esp` sinks, if any.
    pub serial: Option<Arc<dyn SerialResolver>>,
    /// Preview flow control.
    pub preview_gate: PreviewGate,
}

impl Default for RunnerConfig {
    fn default() -> Self {
        Self { frame_period: FRAME_PERIOD, spin: SPIN_MARGIN, clock: Arc::new(SystemClock), artnet: None, serial: None, preview_gate: PreviewGate::default() }
    }
}

// ── Handle ───────────────────────────────────────────

/// Owner side of the engine thread: queue commands, read timing, shut down.
pub struct EngineHandle {
    tx: Sender<EngineCommand>,
    thread: Option<JoinHandle<()>>,
    timing: Arc<Mutex<(TimingStats, u64)>>,
    /// Stage timings of the last ticks (`stages.rs`).
    stages: Arc<Mutex<TickStages>>,
    outbox: UiOutbox,
    /// The plugin runtime shared with the engine (None for test renderers).
    runtime: Option<WasmtimeRuntime>,
}

impl EngineHandle {
    /// Starts the engine thread with the native plugin runtime.
    pub fn spawn(config: RunnerConfig) -> Result<Self, String> {
        // Render pool sized and set up before the engine's first frame.
        configure_engine_pools();
        let runtime = WasmtimeRuntime::new().map_err(|e| format!("plugin runtime failed to start: {e:?}"))?;
        let outbox = UiOutbox::start();
        let events = outbox.clone();
        runtime.set_event_sink(move |e| {
            events.event(&EngineEvent::from(e));
        });
        let start_ms = config.clock.now_ms();
        let shared = runtime.clone();
        let mut handle = Self::spawn_with(config, outbox, move || EngineCore::new(runtime, start_ms))?;
        handle.runtime = Some(shared);
        Ok(handle)
    }

    /// Loads a plugin module: compiles it on the *calling* thread (cranelift
    /// takes tens of ms per module, which would stall frames on the engine
    /// thread), then queues `LoadPlugin`, which finds it cached and only
    /// re-prepares disabled instances. A compile failure is reported as
    /// `plugin-error` (instance −1) and nothing is queued.
    #[cfg(test)]
    pub fn load_plugin(&self, hash: String, wasm: Vec<u8>) -> Result<(), String> {
        if let Some(rt) = &self.runtime {
            if rt.compile(&hash, &wasm).is_err() {
                return Ok(());
            }
        }
        self.send(EngineCommand::LoadPlugin { hash, wasm })
    }

    /// A clone of this handle's command sender and runtime, for loading plugins off the caller's thread.
    pub fn plugin_loader(&self) -> (Sender<EngineCommand>, Option<WasmtimeRuntime>) {
        (self.tx.clone(), self.runtime.clone())
    }

    /// Starts the thread around the renderer `make` builds on it (the
    /// engine is not `Send`, so it is created on the engine thread).
    pub fn spawn_with<R: Renderer + 'static>(config: RunnerConfig, outbox: UiOutbox, make: impl FnOnce() -> R + Send + 'static) -> Result<Self, String> {
        let (tx, rx) = mpsc::channel();
        let timing = Arc::new(Mutex::new((TimingStats::default(), 0u64)));
        let t = Arc::clone(&timing);
        let stages = Arc::new(Mutex::new(TickStages::default()));
        let st = Arc::clone(&stages);
        let ui = outbox.clone();
        let thread = std::thread::Builder::new()
            .name("pm-engine".into())
            .spawn(move || {
                raise_thread_priority(config.frame_period, COMPUTATION_BUDGET);
                EngineThread::new(make(), config, ui, t, st).run(rx);
            })
            .map_err(|e| format!("cannot start the engine thread: {e}"))?;
        Ok(Self { tx, thread: Some(thread), timing, stages, outbox, runtime: None })
    }

    /// Queues a command (never blocks).
    pub fn send(&self, cmd: EngineCommand) -> Result<(), String> {
        self.tx.send(cmd).map_err(|_| "the engine thread has stopped".to_string())
    }

    #[cfg(test)]
    /// A sender for other threads.
    #[cfg(test)]
    pub fn sender(&self) -> Sender<EngineCommand> {
        self.tx.clone()
    }

    /// Frame interval statistics.
    pub fn timing(&self) -> TimingReport {
        let t = self.timing.lock().unwrap_or_else(|e| e.into_inner());
        t.0.report(t.1)
    }

    /// Stage timings over the last ticks (`stages.rs`; read by measurements).
    #[allow(dead_code)]
    pub fn stages(&self) -> StageReport {
        self.stages.lock().unwrap_or_else(|e| e.into_inner()).report(Instant::now())
    }

    /// Starts a new stage window (measurements: after warm-up).
    #[allow(dead_code)]
    pub fn reset_stages(&self) {
        self.stages.lock().unwrap_or_else(|e| e.into_inner()).reset(Instant::now());
    }

    /// Stops the thread (sinks closed, activity ended) and the UI delivery.
    #[cfg(test)]
    pub fn shutdown(mut self) {
        self.stop();
    }

    /// Shared by `shutdown` and `Drop`.
    fn stop(&mut self) {
        let _ = self.tx.send(EngineCommand::Shutdown);
        if let Some(h) = self.thread.take() {
            let _ = h.join();
        }
        self.outbox.stop();
    }
}

impl Drop for EngineHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

// ── Thread ───────────────────────────────────────────

/// State owned by the engine thread.
struct EngineThread<R: Renderer> {
    renderer: R,
    config: RunnerConfig,
    outbox: UiOutbox,
    sinks: SinkSet,
    gate: PreviewGate,
    activity: OutputActivity,
    timing: Arc<Mutex<(TimingStats, u64)>>,
    stages: Arc<Mutex<TickStages>>,
    /// Stage times of the tick in progress.
    sample: TickSample,
    /// Picks the real-time or the normal render pool per show.
    governor: PoolGovernor,
    subscribed: bool,
    /// Rendering paused after repeated panics, until the next engine command.
    halted: bool,
    consecutive_panics: u32,
    /// Non-fatal failure messages already reported (each once, as the worker).
    reported: HashSet<String>,
    events: Vec<EngineEvent>,
    /// Last received command, not applied yet (coalescing, see `drain`).
    held: Option<EngineCommand>,
    /// Result of the running background job (a large layout, `Renderer::stage`).
    job: Option<Receiver<std::thread::Result<Box<dyn Any + Send>>>>,
    /// Engine commands that arrived while the job runs, applied in order
    /// after its result (host commands never wait).
    waiting: VecDeque<EngineCommand>,
}

/// The renderer, lent to a real-time pool worker for one frame.
///
/// `EngineCore` is not `Send` only because its engine holds the plugin
/// runtime as `Box<dyn ModifierRuntime>` (the trait has no `Send` bound);
/// the runtime behind it is `WasmtimeRuntime` (`Arc<Mutex<…>>`, already
/// driven from pool workers by the parallel plugin render) and nothing in
/// the engine is tied to its thread (no `Rc`, no thread-locals).
struct SendRef<'a, R>(&'a mut R);

// SAFETY: `par::render` runs the closure to completion while the engine
// thread blocks in `install`, so the renderer is used by exactly one thread
// at a time and the borrow ends before the engine thread touches it again;
// the renderer has no thread affinity (see above).
unsafe impl<R> Send for SendRef<'_, R> {}

/// True for a command that replaces the show (full layout, channels,
/// effects or modifiers sync; not deltas or faders): the pool governor
/// evaluates the new show afresh.
fn is_show_change(cmd: &EngineCommand) -> bool {
    match cmd {
        EngineCommand::Dispatch { packet_type, .. } => matches!(*packet_type, 0x14 | 0x15) || *packet_type == EFFECTS_PACKET_TYPE,
        EngineCommand::SyncModifiers { .. } => true,
        _ => false,
    }
}

/// Text of a panic payload.
fn panic_message(p: &(dyn std::any::Any + Send)) -> String {
    p.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| p.downcast_ref::<String>().cloned()).unwrap_or_else(|| "unknown panic".into())
}

impl<R: Renderer> EngineThread<R> {
    fn new(renderer: R, config: RunnerConfig, outbox: UiOutbox, timing: Arc<Mutex<(TimingStats, u64)>>, stages: Arc<Mutex<TickStages>>) -> Self {
        let ui = outbox.clone();
        let emit: Emit = Arc::new(move |e: EngineEvent| {
            ui.event(&e);
        });
        let sinks = SinkSet::new(SinkEnv { artnet: config.artnet.clone(), serial: config.serial.clone(), emit });
        let gate = config.preview_gate.clone();
        Self {
            renderer,
            config,
            outbox,
            sinks,
            gate,
            activity: OutputActivity::default(),
            timing,
            stages,
            sample: TickSample::default(),
            governor: PoolGovernor::new(),
            subscribed: false,
            halted: false,
            consecutive_panics: 0,
            reported: HashSet::new(),
            events: Vec::new(),
            held: None,
            job: None,
            waiting: VecDeque::new(),
        }
    }

    /// The frame loop; returns on `Shutdown` or when every sender is gone.
    fn run(mut self, rx: Receiver<EngineCommand>) {
        let mut timer = FrameTimer::new(self.config.frame_period, self.config.spin, Instant::now() + self.config.frame_period);
        loop {
            let deadline = timer.deadline();
            let woke = timer.wait();
            self.sample = TickSample::default();
            self.sample.0[0] = woke.saturating_duration_since(deadline).as_secs_f64() as f32 * 1e6;
            if let Ok(mut t) = self.timing.lock() {
                t.0.record(woke);
                t.1 = timer.overruns();
            }
            self.poll_job();
            if !self.drain(&rx, woke + DRAIN_BUDGET) {
                break;
            }
            self.sample.0[1] = us_since(woke);
            if self.frame() {
                self.govern_pool();
            }
            let tail = Instant::now();
            self.sinks.poll_stats(tail, &mut self.events);
            self.activity.set_active(self.sinks.is_active());
            self.flush_events();
            self.sample.0[10] = us_since(tail);
            if let Ok(mut s) = self.stages.lock() {
                s.record(self.sample, Instant::now());
            }
        }
        // Dropping the sinks closes their sessions; the activity ends with them.
        self.sinks = SinkSet::new(SinkEnv { artnet: None, serial: None, emit: Arc::new(|_| {}) });
        self.activity.set_active(false);
        self.flush_events();
    }

    /// Applies queued commands until `deadline`; false = stop the thread.
    /// The last received command is held back one step so a directly
    /// following command of the same kind can replace it (`superseded_by`):
    /// a burst of layout packets costs one parse, not one per packet.
    fn drain(&mut self, rx: &Receiver<EngineCommand>, deadline: Instant) -> bool {
        loop {
            match rx.try_recv() {
                Ok(EngineCommand::Shutdown) | Err(TryRecvError::Disconnected) => return false,
                Ok(cmd) => {
                    // A state command directly followed by one of the same kind is redundant.
                    if let Some(prev) = self.held.take() {
                        if !prev.superseded_by(&cmd) {
                            self.handle(prev);
                        }
                    }
                    self.held = Some(cmd);
                }
                Err(TryRecvError::Empty) => {
                    if let Some(cmd) = self.held.take() {
                        self.handle(cmd);
                    }
                    return true;
                }
            }
            if Instant::now() >= deadline {
                // The held command stays for the next frame (it may still be superseded).
                return true;
            }
        }
    }

    /// One command: host commands here, engine commands to the renderer.
    fn handle(&mut self, cmd: EngineCommand) {
        let now_ms = self.config.clock.now_ms();
        match cmd {
            EngineCommand::SetSinks(assignments) => {
                let events = self.sinks.apply(&assignments, now_ms);
                self.events.extend(events);
            }
            EngineCommand::Subscribe(channel) => {
                self.outbox.subscribe(channel);
                self.subscribed = true;
                self.gate.reset();
            }
            EngineCommand::Unsubscribe => {
                self.outbox.unsubscribe();
                self.subscribed = false;
            }
            EngineCommand::PreviewAck(seq) => self.gate.ack(seq, Instant::now()),
            EngineCommand::Shutdown => {}
            cmd => {
                // New state: a halted engine gets another chance.
                self.halted = false;
                self.consecutive_panics = 0;
                if self.job.is_some() {
                    // Applied after the job, in order (a command superseding
                    // the last waiting one replaces it, as in `drain`).
                    if self.waiting.back().is_some_and(|last| last.superseded_by(&cmd)) {
                        self.waiting.pop_back();
                    }
                    self.waiting.push_back(cmd);
                    return;
                }
                self.apply_engine(cmd, now_ms);
            }
        }
    }

    /// Applies an engine command, or starts it as a background job.
    fn apply_engine(&mut self, cmd: EngineCommand, now_ms: f64) {
        let kind = match &cmd {
            EngineCommand::Dispatch { packet_type, .. } => usize::from(*packet_type),
            EngineCommand::SyncModifiers { .. } => CMD_MODIFIERS,
            _ => CMD_OTHER,
        };
        if is_show_change(&cmd) {
            self.governor.show_changed();
        }
        let started = Instant::now();
        let Self { renderer, events, .. } = self;
        let applied = catch_unwind(AssertUnwindSafe(|| match renderer.stage(cmd) {
            Ok(job) => Some(job),
            Err(cmd) => {
                renderer.apply(cmd, now_ms, events);
                None
            }
        }));
        match applied {
            Ok(Some(job)) => {
                let (tx, rx) = mpsc::channel();
                let spawned = std::thread::Builder::new().name("pm-layout-job".into()).spawn(move || {
                    let _ = tx.send(catch_unwind(AssertUnwindSafe(job)));
                });
                match spawned {
                    Ok(_) => self.job = Some(rx),
                    // No thread: the replay cache has the packet, a rebuild applies it.
                    Err(e) => self.on_panic(FailureKind::Dispatch, &format!("cannot start a layout job: {e}"), now_ms),
                }
            }
            Ok(None) => {}
            Err(p) => self.on_panic(FailureKind::Dispatch, &panic_message(p.as_ref()), now_ms),
        }
        self.record_command(kind, started);
    }

    /// Adds one command's engine-thread time to the stage timings.
    fn record_command(&self, kind: usize, started: Instant) {
        if let Ok(mut s) = self.stages.lock() {
            s.command(kind, us_since(started));
        }
    }

    /// Installs a finished background job, then applies the commands that
    /// waited for it (until one starts the next job).
    fn poll_job(&mut self) {
        let Some(rx) = &self.job else { return };
        let result = match rx.try_recv() {
            Ok(result) => result,
            Err(TryRecvError::Empty) => return,
            Err(TryRecvError::Disconnected) => Err(Box::new("the layout job thread ended without a result") as Box<dyn Any + Send>),
        };
        self.job = None;
        let now_ms = self.config.clock.now_ms();
        let started = Instant::now();
        match result {
            Ok(value) => {
                let Self { renderer, events, .. } = self;
                if let Err(p) = catch_unwind(AssertUnwindSafe(|| renderer.finish(value, now_ms, events))) {
                    self.on_panic(FailureKind::Dispatch, &panic_message(p.as_ref()), now_ms);
                }
            }
            // The replay cache already holds the packet: the rebuild applies it.
            Err(p) => self.on_panic(FailureKind::Dispatch, &panic_message(p.as_ref()), now_ms),
        }
        self.record_command(CMD_JOB_INSTALL, started);
        while self.job.is_none() {
            let Some(cmd) = self.waiting.pop_front() else { break };
            self.apply_engine(cmd, now_ms);
        }
    }

    /// Feeds the render time of the tick to the pool governor.
    fn govern_pool(&mut self) {
        let render = Duration::from_secs_f64(f64::from(self.sample.0[2].max(0.0)) / 1e6);
        match self.governor.tick(render, Instant::now()) {
            Some(PoolChange::Demoted) => eprintln!("[engine] frames do not fit the tick: rendering on the normal pool"),
            Some(PoolChange::Promoted) => eprintln!("[engine] frames fit the tick: rendering on the real-time pool"),
            None => {}
        }
    }

    /// Renders, feeds the sinks and maybe the UI; true when a frame was rendered.
    fn frame(&mut self) -> bool {
        if self.halted {
            return false;
        }
        let now_ms = self.config.clock.now_ms();
        let Self { renderer, sinks, gate, outbox, subscribed, sample, .. } = self;
        let rendered = catch_unwind(AssertUnwindSafe(|| {
            let t = Instant::now();
            // On the real-time pool while the governor chose it (`par::render`).
            let job = SendRef(renderer);
            let frame = par::render(move || {
                let job = job;
                job.0.tick(now_ms)
            });
            sample.0[2] = us_since(t);
            // Sinks and the preview read the engine's buffer in place.
            let t = Instant::now();
            sinks.submit(frame.dmx);
            sample.0[8] = us_since(t);
            let t = Instant::now();
            if *subscribed {
                if let Some(seq) = gate.admit(Instant::now()) {
                    outbox.preview(encode_preview(seq, &frame));
                }
            }
            sample.0[9] = us_since(t);
        }));
        if let Some(st) = self.renderer.stage_times() {
            self.sample.set_engine(&st);
        }
        match rendered {
            Ok(()) => {
                self.consecutive_panics = 0;
                true
            }
            Err(p) => {
                self.on_panic(FailureKind::Render, &panic_message(p.as_ref()), now_ms);
                false
            }
        }
    }

    /// Reports a panic and rebuilds the engine (or halts it, see module comment).
    fn on_panic(&mut self, kind: FailureKind, message: &str, now_ms: f64) {
        self.consecutive_panics += 1;
        let what = if kind == FailureKind::Render { "render" } else { "packet handling" };
        self.report(kind, format!("Engine {what} panicked: {message}"));
        if self.consecutive_panics >= MAX_CONSECUTIVE_PANICS {
            self.halted = true;
            self.report(kind, format!("Engine stopped rendering after {MAX_CONSECUTIVE_PANICS} panics in a row; it resumes with the next change."));
            return;
        }
        let renderer = &mut self.renderer;
        match catch_unwind(AssertUnwindSafe(|| renderer.rebuild(now_ms))) {
            Ok(()) => self.events.push(EngineEvent::EngineRespawned { suspended: Vec::new() }),
            Err(p) => {
                self.halted = true;
                self.report(kind, format!("Engine rebuild panicked: {}", panic_message(p.as_ref())));
            }
        }
    }

    /// Queues a non-fatal failure event.
    fn report(&mut self, kind: FailureKind, message: String) {
        eprintln!("[engine] {message}");
        self.events.push(EngineEvent::failed(kind, message, false));
    }

    /// Hands queued events to the UI outbox; a non-fatal failure is sent
    /// once per message (as the worker's `reportFailure`).
    fn flush_events(&mut self) {
        for e in self.events.drain(..) {
            if let EngineEvent::EngineFailed { failure } = &e {
                if !failure.fatal && !self.reported.insert(failure.message.clone()) {
                    continue;
                }
            }
            self.outbox.event(&e);
        }
    }
}
