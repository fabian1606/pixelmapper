//! Deadline scheduling of the engine thread (ADR 0005 D6) and its jitter
//! statistics.
//!
//! The thread keeps an absolute next-frame deadline (no drift from render
//! time), sleeps until [`SPIN_MARGIN`] before it, then spins the rest: OS
//! sleeps overshoot by up to a millisecond or more, a short spin does not.
//! A frame that is late by more than a whole period is not caught up in a
//! burst; the schedule restarts from now (`overruns` counts it).

use std::time::{Duration, Instant};

/// Frame period of the engine, as the worker's `setInterval(tick, 16)` (62.5 Hz).
pub const FRAME_PERIOD: Duration = Duration::from_millis(16);
/// CPU time per frame the engine thread asks the scheduler for (`activity.rs`).
pub const COMPUTATION_BUDGET: Duration = Duration::from_millis(5);
/// Time before a deadline that is spun instead of slept.
pub const SPIN_MARGIN: Duration = Duration::from_micros(1500);

/// Absolute-deadline frame timer.
#[derive(Debug, Clone)]
pub struct FrameTimer {
    period: Duration,
    spin: Duration,
    next: Instant,
    overruns: u64,
}

impl FrameTimer {
    /// A timer whose first deadline is `start`.
    pub fn new(period: Duration, spin: Duration, start: Instant) -> Self {
        Self { period, spin, next: start, overruns: 0 }
    }

    /// The next deadline.
    #[cfg(test)]
    pub fn next_deadline(&self) -> Instant {
        self.next
    }

    /// The deadline the next `wait` sleeps until (stage timings: wake-up lateness).
    pub fn deadline(&self) -> Instant {
        self.next
    }

    /// Frames whose deadline was missed by more than a period.
    pub fn overruns(&self) -> u64 {
        self.overruns
    }

    /// Waits for the next deadline and schedules the one after it; returns the wake-up instant.
    pub fn wait(&mut self) -> Instant {
        sleep_until(self.next, self.spin);
        let now = Instant::now();
        self.advance(now);
        now
    }

    /// Schedules the deadline after the current one, as seen at `now`.
    pub fn advance(&mut self, now: Instant) {
        self.next += self.period;
        if now > self.next {
            // More than a period late (stall, debugger, system sleep): restart from now.
            self.overruns += 1;
            self.next = now + self.period;
        }
    }
}

/// Sleeps until `spin` before `deadline`, then spins until it.
pub fn sleep_until(deadline: Instant, spin: Duration) {
    let now = Instant::now();
    if deadline <= now {
        return;
    }
    let remaining = deadline - now;
    if remaining > spin {
        std::thread::sleep(remaining - spin);
    }
    while Instant::now() < deadline {
        std::hint::spin_loop();
    }
}

// ── Jitter statistics ────────────────────────────────

/// Frame interval samples kept for the statistics (~16 s at 62.5 Hz).
pub const TIMING_WINDOW: usize = 1024;

/// Ring buffer of frame start instants → interval percentiles.
#[derive(Debug, Clone, Default)]
pub struct TimingStats {
    intervals_us: Vec<u32>,
    next: usize,
    last: Option<Instant>,
    frames: u64,
}

/// Interval percentiles in ms (`engine_timing` and tests).
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimingReport {
    /// Frames rendered since start.
    pub frames: u64,
    /// Intervals in the window.
    pub samples: usize,
    /// Median frame interval.
    pub p50_ms: f64,
    /// 99th percentile.
    pub p99_ms: f64,
    /// Longest interval in the window.
    pub max_ms: f64,
    /// Shortest interval in the window.
    pub min_ms: f64,
    /// Deadlines missed by more than a period.
    pub overruns: u64,
}

impl TimingStats {
    /// Records the start of a frame.
    pub fn record(&mut self, at: Instant) {
        if let Some(prev) = self.last {
            let us = at.duration_since(prev).as_micros().min(u128::from(u32::MAX)) as u32;
            if self.intervals_us.len() < TIMING_WINDOW {
                self.intervals_us.push(us);
            } else {
                self.intervals_us[self.next] = us;
            }
            self.next = (self.next + 1) % TIMING_WINDOW;
        }
        self.last = Some(at);
        self.frames += 1;
    }

    /// Percentiles of the window.
    pub fn report(&self, overruns: u64) -> TimingReport {
        let mut v = self.intervals_us.clone();
        v.sort_unstable();
        let pick = |q: f64| -> f64 {
            if v.is_empty() {
                return 0.0;
            }
            let i = ((v.len() - 1) as f64 * q).round() as usize;
            f64::from(v[i]) / 1000.0
        };
        TimingReport {
            frames: self.frames,
            samples: v.len(),
            p50_ms: pick(0.5),
            p99_ms: pick(0.99),
            max_ms: pick(1.0),
            min_ms: pick(0.0),
            overruns,
        }
    }
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deadlines_are_absolute_and_a_long_stall_restarts_the_schedule() {
        let t0 = Instant::now();
        let mut t = FrameTimer::new(FRAME_PERIOD, SPIN_MARGIN, t0);
        // Woken 3 ms late: the next deadline still sits on the grid (no drift).
        t.advance(t0 + Duration::from_millis(3));
        assert_eq!(t.next_deadline(), t0 + FRAME_PERIOD);
        // Stalled for 100 ms: no burst of catch-up frames.
        t.advance(t0 + Duration::from_millis(116));
        assert_eq!(t.overruns(), 1);
        assert_eq!(t.next_deadline(), t0 + Duration::from_millis(116) + FRAME_PERIOD);
    }

    #[test]
    fn percentiles_of_recorded_intervals() {
        let t0 = Instant::now();
        let mut s = TimingStats::default();
        let mut at = t0;
        for i in 0..101u64 {
            s.record(at);
            // 99 intervals of 16 ms, one of 20 ms.
            at += Duration::from_millis(if i == 50 { 20 } else { 16 });
        }
        let r = s.report(0);
        assert_eq!(r.frames, 101);
        assert_eq!(r.samples, 100);
        assert_eq!(r.p50_ms, 16.0);
        assert_eq!(r.max_ms, 20.0);
    }

    /// Measures the real timer on this machine (jitter report; loose bound so CI load does not flake).
    #[test]
    fn real_timer_jitter() {
        let rt = crate::engine::activity::raise_thread_priority(FRAME_PERIOD, COMPUTATION_BUDGET);
        let mut t = FrameTimer::new(FRAME_PERIOD, SPIN_MARGIN, Instant::now() + FRAME_PERIOD);
        let mut s = TimingStats::default();
        for _ in 0..250 {
            s.record(t.wait());
        }
        let r = s.report(t.overruns());
        eprintln!("[engine-timer] 250 frames (time-constraint policy: {rt}): p50 {:.3} ms, p99 {:.3} ms, min {:.3} ms, max {:.3} ms, overruns {}", r.p50_ms, r.p99_ms, r.min_ms, r.max_ms, r.overruns);
        assert!((r.p50_ms - 16.0).abs() < 1.0, "median interval {} ms", r.p50_ms);
    }
}
