//! Keeps the real-time render pool from monopolising the Mac.
//!
//! Real-time render workers (`activity.rs` → *Real-time policy*) are only
//! harmless while a frame fits into the tick: then every worker blocks for
//! the rest of the period and other threads get those cores. A show that the
//! pool cannot render in time (e.g. four plugins on every pixel at 1M
//! channels on an M3) keeps the workers busy without pause, and real-time
//! workers that never block starve the rest of the system (measured: a 10 ms
//! sleep at user-interactive QoS woke up to 0.9 s late, half of all wake-ups
//! more than 20 ms late).
//!
//! The engine thread feeds every tick's render time into [`PoolGovernor`]:
//! when at least [`DEMOTE_LONG_TICKS`] of the last [`WINDOW`] renders took
//! longer than [`LONG_RENDER`], the workers go back to normal (time-sharing)
//! scheduling at user-interactive QoS, the former default. After a hold-off
//! ([`FIRST_HOLD_OFF`], doubled after every retry that failed, at most
//! [`MAX_HOLD_OFF`]) they are promoted again and the window starts over; a
//! promotion that holds for [`STABLE_AFTER`] resets the hold-off. Frames that
//! fit never trigger it. No-op without registered workers (real time off,
//! other platforms).

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Renders counted per decision.
pub const WINDOW: usize = 64;
/// A render this long leaves the workers no pause before the next tick.
pub const LONG_RENDER: Duration = Duration::from_millis(15);
/// Long renders within [`WINDOW`] that demote the pool (half: a load spike
/// of a few hundred ms, when every thread of the Mac waits, is not enough;
/// a quarter demoted the 2-plugin 1M show that fits after one such spike).
pub const DEMOTE_LONG_TICKS: usize = 32;
/// First wait before real time is tried again.
pub const FIRST_HOLD_OFF: Duration = Duration::from_secs(5);
/// Longest wait between retries.
pub const MAX_HOLD_OFF: Duration = Duration::from_secs(60);
/// A promotion that lasts this long resets the hold-off.
pub const STABLE_AFTER: Duration = Duration::from_secs(30);

/// Mach ports of the real-time render workers and their computation budget.
static WORKERS: Mutex<(Vec<u32>, Duration)> = Mutex::new((Vec::new(), Duration::ZERO));

/// Registers the calling pool worker (called once per worker at start) and
/// gives it the time-constraint policy.
#[cfg(target_os = "macos")]
pub fn register_worker(port: u32, budget: Duration) {
    super::activity::mac::set_time_constraint_on(port, super::timer::FRAME_PERIOD, budget);
    let mut w = WORKERS.lock().unwrap_or_else(|e| e.into_inner());
    w.0.push(port);
    w.1 = budget;
}

/// Sets every registered worker to real time (`true`) or normal scheduling.
fn set_workers_realtime(realtime: bool) {
    let w = WORKERS.lock().unwrap_or_else(|e| e.into_inner());
    #[cfg(target_os = "macos")]
    for &port in &w.0 {
        if realtime {
            super::activity::mac::set_time_constraint_on(port, super::timer::FRAME_PERIOD, w.1);
        } else {
            super::activity::mac::set_standard_policy_on(port);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (realtime, &w);
}

/// True when workers are registered (the pool runs with real time).
fn has_workers() -> bool {
    !WORKERS.lock().unwrap_or_else(|e| e.into_inner()).0.is_empty()
}

// ── Governor ─────────────────────────────────────────

/// What a tick changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PoolChange {
    /// Workers demoted to normal scheduling (frames did not fit).
    Demoted,
    /// Workers back on real time (retry).
    Promoted,
}

/// Decision state, owned by the engine thread (pure; [`PoolGovernor::tick`]
/// applies the decisions to the workers).
#[derive(Debug)]
pub struct PoolGovernor {
    /// Long-render flags of the last ticks (ring) and how many are set.
    ring: [bool; WINDOW],
    next: usize,
    filled: usize,
    long: usize,
    /// Workers currently on real time.
    realtime: bool,
    /// When the demoted pool is tried again.
    retry_at: Option<Instant>,
    /// Current hold-off.
    hold_off: Duration,
    /// Since when the pool has been on real time.
    promoted_at: Instant,
}

impl PoolGovernor {
    /// A governor for a pool that starts on real time at `now`.
    pub fn new(now: Instant) -> Self {
        Self { ring: [false; WINDOW], next: 0, filled: 0, long: 0, realtime: true, retry_at: None, hold_off: FIRST_HOLD_OFF, promoted_at: now }
    }

    /// True while the workers run on real time.
    #[cfg(test)]
    pub fn is_realtime(&self) -> bool {
        self.realtime
    }

    /// Records one rendered tick and applies a decision to the registered
    /// workers (none registered: nothing happens).
    pub fn tick(&mut self, render: Duration, now: Instant) -> Option<PoolChange> {
        if !has_workers() {
            return None;
        }
        let change = self.decide(render, now);
        if let Some(c) = change {
            set_workers_realtime(c == PoolChange::Promoted);
        }
        change
    }

    /// The decision for one tick (pure).
    pub fn decide(&mut self, render: Duration, now: Instant) -> Option<PoolChange> {
        if !self.realtime {
            if self.retry_at.is_some_and(|at| now >= at) {
                self.realtime = true;
                self.retry_at = None;
                self.promoted_at = now;
                self.clear();
                return Some(PoolChange::Promoted);
            }
            return None;
        }
        if now.duration_since(self.promoted_at) >= STABLE_AFTER {
            self.hold_off = FIRST_HOLD_OFF;
        }
        let long = render > LONG_RENDER;
        if self.filled == WINDOW && self.ring[self.next] {
            self.long -= 1;
        }
        self.ring[self.next] = long;
        self.long += usize::from(long);
        self.next = (self.next + 1) % WINDOW;
        self.filled = (self.filled + 1).min(WINDOW);
        if self.long >= DEMOTE_LONG_TICKS {
            self.realtime = false;
            self.retry_at = Some(now + self.hold_off);
            self.hold_off = (self.hold_off * 2).min(MAX_HOLD_OFF);
            self.clear();
            return Some(PoolChange::Demoted);
        }
        None
    }

    /// Empties the window.
    fn clear(&mut self) {
        self.ring = [false; WINDOW];
        self.next = 0;
        self.filled = 0;
        self.long = 0;
    }
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Duration = Duration::from_millis(1);

    #[test]
    fn frames_that_fit_keep_real_time() {
        let t0 = Instant::now();
        let mut g = PoolGovernor::new(t0);
        // 31 long renders in every window of 64 stay below the threshold.
        for i in 0..10_000u32 {
            let render = if i % 64 < 31 { 20 * MS } else { 11 * MS };
            assert_eq!(g.decide(render, t0 + 16 * MS * i), None, "tick {i}");
        }
        assert!(g.is_realtime());
    }

    #[test]
    fn overload_demotes_and_retries_with_growing_hold_off() {
        let t0 = Instant::now();
        let mut g = PoolGovernor::new(t0);
        let mut now = t0;
        let mut step = |g: &mut PoolGovernor, render: Duration| {
            now += 16 * MS;
            (g.decide(render, now), now)
        };
        // 32 long renders demote at once.
        for _ in 0..31 {
            assert_eq!(step(&mut g, 25 * MS).0, None);
        }
        let (c, at) = step(&mut g, 25 * MS);
        assert_eq!(c, Some(PoolChange::Demoted));
        // Nothing until the hold-off, then a retry.
        let mut promoted = None;
        for _ in 0..1_000 {
            if let (Some(c), t) = step(&mut g, 25 * MS) {
                promoted = Some((c, t));
                break;
            }
        }
        let (c, t) = promoted.unwrap();
        assert_eq!(c, PoolChange::Promoted);
        assert!(t >= at + FIRST_HOLD_OFF && t < at + FIRST_HOLD_OFF + 20 * MS);
        // Still overloaded: demoted again, the next hold-off is twice as long.
        for _ in 0..31 {
            assert_eq!(step(&mut g, 25 * MS).0, None);
        }
        let (c, at) = step(&mut g, 25 * MS);
        assert_eq!(c, Some(PoolChange::Demoted));
        let mut n = 0u32;
        while step(&mut g, 25 * MS).0.is_none() {
            n += 1;
        }
        assert!(Duration::from_millis(16) * n >= FIRST_HOLD_OFF * 2 - 20 * MS, "second hold-off {n} ticks after {at:?}");
    }

    #[test]
    fn a_stable_promotion_resets_the_hold_off() {
        let t0 = Instant::now();
        let mut g = PoolGovernor::new(t0);
        let mut now = t0;
        for _ in 0..DEMOTE_LONG_TICKS {
            now += 16 * MS;
            g.decide(25 * MS, now);
        }
        assert!(!g.is_realtime());
        now += FIRST_HOLD_OFF;
        assert_eq!(g.decide(11 * MS, now), Some(PoolChange::Promoted));
        // Fits for longer than STABLE_AFTER, then overload again: back to the first hold-off.
        now += STABLE_AFTER;
        assert_eq!(g.decide(11 * MS, now), None);
        for _ in 0..DEMOTE_LONG_TICKS {
            now += 16 * MS;
            g.decide(25 * MS, now);
        }
        assert_eq!(g.retry_at, Some(now + FIRST_HOLD_OFF));
    }
}
