//! Stage timings of the engine thread's tick (measurements, not behaviour).
//!
//! Every tick records how long its stages took on the engine thread: wake-up
//! lateness against the deadline, command drain, render (with the engine's
//! own split: chasers, effects, plugin frames, blend, output), sink submit,
//! preview encode / hand-over and the stats / event tail. [`TickStages`]
//! keeps the last [`STAGE_WINDOW`] ticks and reports median / p99 / max per
//! stage plus the process CPU time over the window (cores in use), which is
//! less load-sensitive than wall times.
//!
//! `PM_ENGINE_STAGES=1` prints a report to stderr every [`LOG_EVERY`] (the
//! desktop app's terminal under `bun run dev:tauri`); tests read
//! `EngineHandle::stages`.

use std::time::{Duration, Instant};

use rs_engine_core::engine::StageTimes;

/// Ticks kept for the report (~16 s at 62.5 Hz).
pub const STAGE_WINDOW: usize = 1024;
/// Interval of the stderr report with `PM_ENGINE_STAGES=1`.
pub const LOG_EVERY: Duration = Duration::from_secs(5);

/// Number of stage columns of one tick.
const COLUMNS: usize = 11;
/// Column names (report order).
pub const COLUMN_NAMES: [&str; COLUMNS] = ["late", "drain", "render", "chasers", "effects", "plugins", "blend", "output", "sinks", "preview", "tail"];

/// One tick's stage times in µs (see [`COLUMN_NAMES`]).
#[derive(Debug, Clone, Copy, Default)]
pub struct TickSample(pub [f32; COLUMNS]);

impl TickSample {
    /// Copies the engine's own split of the render stage.
    pub fn set_engine(&mut self, s: &StageTimes) {
        self.0[3] = s.chasers as f32;
        self.0[4] = s.effects as f32;
        self.0[5] = s.plugins as f32;
        self.0[6] = s.blend as f32;
        self.0[7] = s.output as f32;
    }
}

/// Percentiles of one column in ms.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct StageStat {
    pub p50_ms: f64,
    pub p99_ms: f64,
    pub max_ms: f64,
}

/// Report over the window.
#[derive(Debug, Clone, Default)]
pub struct StageReport {
    /// Ticks in the window.
    pub ticks: usize,
    /// Per column (see [`COLUMN_NAMES`]).
    pub stats: Vec<(&'static str, StageStat)>,
    /// Ticks whose engine-thread work (drain → tail) exceeded the period.
    pub over_period: usize,
    /// Process CPU time over the window divided by its wall time (cores busy).
    pub cores_busy: f64,
    /// Engine commands applied since the window started, per kind:
    /// (label, count, mean ms, max ms).
    pub commands: Vec<(String, u64, f64, f64)>,
}

impl std::fmt::Display for StageReport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ticks, {} over 16 ms, process cores busy {:.2} | ms p50/p99/max:", self.ticks, self.over_period, self.cores_busy)?;
        for (name, s) in &self.stats {
            write!(f, " {name} {:.2}/{:.2}/{:.2}", s.p50_ms, s.p99_ms, s.max_ms)?;
        }
        if !self.commands.is_empty() {
            write!(f, " | commands n/mean/max ms:")?;
            for (label, n, mean, max) in &self.commands {
                write!(f, " {label} {n}/{mean:.2}/{max:.2}")?;
            }
        }
        Ok(())
    }
}

/// Ring of tick samples + process CPU at the window start.
#[derive(Debug, Clone)]
pub struct TickStages {
    samples: Vec<TickSample>,
    next: usize,
    /// (wall instant, process CPU seconds) when the window started filling.
    cpu_mark: Option<(Instant, f64)>,
    /// Same for the previous window (the report spans both marks).
    cpu_prev: Option<(Instant, f64)>,
    last_log: Option<Instant>,
    log: bool,
    /// Per command kind (`command_label`): count, total µs, max µs.
    commands: Vec<(u64, f64, f64)>,
}

/// Command kinds of the per-command timings: packet types 0x00–0xFF, then these.
pub const CMD_MODIFIERS: usize = 256;
/// Any other engine command (tempo, plugins, signatures, reset).
pub const CMD_OTHER: usize = 257;
/// Installing a finished layout job (`Renderer::finish`).
pub const CMD_JOB_INSTALL: usize = 258;
/// Number of command kinds.
const CMD_KINDS: usize = 259;

/// Label of a command kind.
fn command_label(kind: usize) -> String {
    match kind {
        CMD_MODIFIERS => "modifiers".into(),
        CMD_OTHER => "other".into(),
        CMD_JOB_INSTALL => "job-install".into(),
        t => format!("0x{t:02X}"),
    }
}

impl Default for TickStages {
    fn default() -> Self {
        Self {
            samples: Vec::with_capacity(STAGE_WINDOW),
            next: 0,
            cpu_mark: None,
            cpu_prev: None,
            last_log: None,
            log: std::env::var("PM_ENGINE_STAGES").is_ok_and(|v| v == "1"),
            commands: vec![(0, 0.0, 0.0); CMD_KINDS],
        }
    }
}

impl TickStages {
    /// Records the time one engine command took on the engine thread.
    pub fn command(&mut self, kind: usize, us: f32) {
        if let Some(c) = self.commands.get_mut(kind) {
            c.0 += 1;
            c.1 += f64::from(us);
            c.2 = c.2.max(f64::from(us));
        }
    }

    /// Records one tick (and maybe logs a report, see module docs).
    pub fn record(&mut self, s: TickSample, now: Instant) {
        if self.samples.len() < STAGE_WINDOW {
            self.samples.push(s);
        } else {
            self.samples[self.next] = s;
        }
        self.next = (self.next + 1) % STAGE_WINDOW;
        if self.cpu_mark.is_none() {
            self.cpu_mark = Some((now, process_cpu_seconds()));
        }
        if self.log && self.last_log.is_none_or(|t| now.duration_since(t) >= LOG_EVERY) {
            if self.last_log.is_some() {
                eprintln!("[engine-stages] {}", self.report(now));
            }
            self.last_log = Some(now);
            // The CPU share of the next report covers the next interval only.
            self.cpu_prev = self.cpu_mark.take();
            self.cpu_mark = Some((now, process_cpu_seconds()));
            self.commands.iter_mut().for_each(|c| *c = (0, 0.0, 0.0));
        }
    }

    /// Percentiles over the window and the CPU share since the last mark.
    pub fn report(&self, now: Instant) -> StageReport {
        let n = self.samples.len();
        let mut stats = Vec::with_capacity(COLUMNS);
        let mut col = Vec::with_capacity(n);
        for (c, name) in COLUMN_NAMES.iter().enumerate() {
            col.clear();
            col.extend(self.samples.iter().map(|s| s.0[c]));
            col.sort_unstable_by(f32::total_cmp);
            let pick = |q: f64| if col.is_empty() { 0.0 } else { f64::from(col[((col.len() - 1) as f64 * q).round() as usize]) / 1000.0 };
            stats.push((*name, StageStat { p50_ms: pick(0.5), p99_ms: pick(0.99), max_ms: pick(1.0) }));
        }
        // Engine-thread work of a tick: drain + render + sinks + preview + tail.
        let over_period = self.samples.iter().filter(|s| s.0[1] + s.0[2] + s.0[8] + s.0[9] + s.0[10] > 16_000.0).count();
        let mark = if self.log { self.cpu_prev.or(self.cpu_mark) } else { self.cpu_mark };
        let cores_busy = mark.map_or(0.0, |(t, cpu)| {
            let wall = now.duration_since(t).as_secs_f64();
            if wall > 0.0 { (process_cpu_seconds() - cpu) / wall } else { 0.0 }
        });
        let commands = self.commands.iter().enumerate().filter(|(_, c)| c.0 > 0).map(|(k, c)| (command_label(k), c.0, c.1 / c.0 as f64 / 1000.0, c.2 / 1000.0)).collect();
        StageReport { ticks: n, stats, over_period, cores_busy, commands }
    }

    /// Starts a new window (measurements: after warm-up).
    #[allow(dead_code)]
    pub fn reset(&mut self, now: Instant) {
        self.samples.clear();
        self.next = 0;
        self.cpu_mark = Some((now, process_cpu_seconds()));
        self.cpu_prev = None;
        self.commands.iter_mut().for_each(|c| *c = (0, 0.0, 0.0));
    }
}

/// µs since `t`.
#[inline]
pub fn us_since(t: Instant) -> f32 {
    t.elapsed().as_secs_f64() as f32 * 1e6
}

/// User + system CPU time of the whole process in seconds (0 where unsupported).
pub fn process_cpu_seconds() -> f64 {
    #[cfg(unix)]
    {
        /// `struct timespec` (64-bit Unix).
        #[repr(C)]
        struct Timespec {
            tv_sec: i64,
            tv_nsec: i64,
        }
        unsafe extern "C" {
            fn clock_gettime(clock_id: u32, tp: *mut Timespec) -> i32;
        }
        /// `CLOCK_PROCESS_CPUTIME_ID` (macOS 12, Linux 2).
        const CLOCK_PROCESS_CPUTIME_ID: u32 = if cfg!(target_os = "macos") { 12 } else { 2 };
        let mut ts = Timespec { tv_sec: 0, tv_nsec: 0 };
        // SAFETY: `ts` is a valid out pointer of the documented layout.
        if unsafe { clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &mut ts) } != 0 {
            return 0.0;
        }
        ts.tv_sec as f64 + ts.tv_nsec as f64 * 1e-9
    }
    #[cfg(not(unix))]
    {
        0.0
    }
}
