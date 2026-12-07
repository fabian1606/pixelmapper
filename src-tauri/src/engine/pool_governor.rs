//! Chooses, per show, between the real-time render pool and the normal one.
//!
//! The engine has two render pools (`activity.rs` → *Real-time policy*,
//! `par.rs` → *Real-time render pool*): `cores − 2` workers with the Mach
//! time-constraint policy, and one worker per core at normal (time-sharing)
//! scheduling. Real time wins while a frame fits into the tick (workers
//! block for the rest of the period; measured at 1M with 2 plugins: frame
//! interval p99 16 ms vs 22–25 ms). A show the pool cannot render within the
//! tick loses with it: real-time workers that never block starve the UI and
//! every other thread, and the six of them render slower than eight normal
//! workers (4 plugins at 1M: render p50 22 ms on six vs 18 ms on eight). The
//! former governor demoted the six workers in place and retried every
//! 5–60 s, so an over-budget show alternated between both bad states
//! (7 transitions per minute) and never ran on all cores.
//!
//! Policy (the engine thread feeds every rendered tick's render time in):
//! - *Real time → normal* as soon as a frame no longer fits: at least
//!   [`DEMOTE_LONG_TICKS`] of the last [`WINDOW`] renders over
//!   [`LONG_RENDER`] (the median; a load spike shorter than that does not
//!   count).
//! - *Normal → real time* only on evidence measured in normal mode: at least
//!   [`PROMOTE_FIT_TICKS`] of the last [`WINDOW`] renders within
//!   [`FIT_RENDER`] (the 75th percentile fits with room for the slower
//!   six-worker pool). No timed retries: a show that does not fit stays on
//!   the normal pool without a single transition.
//! - Hysteresis against a show at the edge (fits normally, not on real
//!   time): a promotion that is demoted again within [`STABLE_AFTER`] holds
//!   further promotions back for [`FIRST_HOLD_OFF`], doubled per such failure
//!   up to [`MAX_HOLD_OFF`].
//! - A show change (full layout, channels, effects or modifiers sync,
//!   [`PoolGovernor::show_changed`]) re-evaluates: it lifts the hold-off and,
//!   in normal mode, empties the window so only the new show's renders count.
//!
//! The decision logic is pure ([`PoolGovernor::decide`]); [`PoolGovernor::tick`]
//! applies it (`par::set_realtime`, and the workers' time-constraint policy
//! is set again on promotion, in case the kernel demoted them). No-op without
//! a real-time pool (`PM_ENGINE_RT=0`, other platforms).

use std::sync::Mutex;
use std::time::{Duration, Instant};

use rs_engine_core::engine::par;

/// Renders counted per decision.
pub const WINDOW: usize = 64;
/// A render this long leaves the real-time workers no pause before the next tick.
pub const LONG_RENDER: Duration = Duration::from_millis(15);
/// Long renders within [`WINDOW`] that leave real time (half: a load spike
/// of a few hundred ms, when every thread of the Mac waits, is not enough).
pub const DEMOTE_LONG_TICKS: usize = 32;
/// A normal-mode render this short also fits on the six real-time workers
/// (measured at 1M: six real-time workers render ~12 % slower than eight
/// normal ones, 2 plugins 11.1 vs 9.9 ms p50).
pub const FIT_RENDER: Duration = Duration::from_millis(12);
/// Fitting renders within [`WINDOW`] that enter real time (three quarters).
pub const PROMOTE_FIT_TICKS: usize = 48;
/// A promotion demoted again within this time counts as failed.
pub const STABLE_AFTER: Duration = Duration::from_secs(30);
/// Hold-off after the first failed promotion.
pub const FIRST_HOLD_OFF: Duration = Duration::from_secs(30);
/// Longest hold-off.
pub const MAX_HOLD_OFF: Duration = Duration::from_secs(600);

/// Mach ports of the real-time render workers and their computation budget.
static WORKERS: Mutex<(Vec<u32>, Duration)> = Mutex::new((Vec::new(), Duration::ZERO));

/// Registers the calling real-time pool worker (called once per worker at
/// start) and gives it the time-constraint policy.
#[cfg(target_os = "macos")]
pub fn register_worker(port: u32, budget: Duration) {
    super::activity::mac::set_time_constraint_on(port, super::timer::FRAME_PERIOD, budget);
    let mut w = WORKERS.lock().unwrap_or_else(|e| e.into_inner());
    w.0.push(port);
    w.1 = budget;
}

/// Switches frames to the real-time pool (`true`, its workers' policy set
/// again) or to the normal pool.
fn apply(realtime: bool) {
    #[cfg(target_os = "macos")]
    if realtime {
        let w = WORKERS.lock().unwrap_or_else(|e| e.into_inner());
        for &port in &w.0 {
            super::activity::mac::set_time_constraint_on(port, super::timer::FRAME_PERIOD, w.1);
        }
    }
    par::set_realtime(realtime);
}

// ── Governor ─────────────────────────────────────────

/// What a tick changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PoolChange {
    /// Frames moved to the normal pool (they did not fit).
    Demoted,
    /// Frames moved to the real-time pool (they fit in normal mode).
    Promoted,
}

/// Decision state, owned by the engine thread.
#[derive(Debug)]
pub struct PoolGovernor {
    /// Render times of the last ticks (ring, µs) since the last switch.
    ring: [u32; WINDOW],
    next: usize,
    filled: usize,
    /// Frames render on the real-time pool.
    realtime: bool,
    /// Since when (None: from the start, not a promotion).
    promoted_at: Option<Instant>,
    /// No promotion before this instant (after a failed one).
    hold_until: Option<Instant>,
    /// Next hold-off.
    hold_off: Duration,
}

impl PoolGovernor {
    /// A governor for an engine that starts on the real-time pool (the
    /// empty show fits; a show that does not demotes within [`WINDOW`] ticks).
    pub fn new() -> Self {
        Self { ring: [0; WINDOW], next: 0, filled: 0, realtime: true, promoted_at: None, hold_until: None, hold_off: FIRST_HOLD_OFF }
    }

    /// True while frames render on the real-time pool.
    #[cfg(test)]
    pub fn is_realtime(&self) -> bool {
        self.realtime
    }

    /// Records one rendered tick and applies a decision (nothing without a
    /// real-time pool).
    pub fn tick(&mut self, render: Duration, now: Instant) -> Option<PoolChange> {
        if !par::has_realtime_pool() {
            return None;
        }
        let change = self.decide(render, now);
        if let Some(c) = change {
            apply(c == PoolChange::Promoted);
        }
        change
    }

    /// The show changed: evaluate it afresh (hold-off lifted; in normal
    /// mode only its own renders count).
    pub fn show_changed(&mut self) {
        self.hold_until = None;
        self.hold_off = FIRST_HOLD_OFF;
        if !self.realtime {
            self.clear();
        }
    }

    /// The decision for one tick (pure).
    pub fn decide(&mut self, render: Duration, now: Instant) -> Option<PoolChange> {
        self.ring[self.next] = render.as_micros().min(u128::from(u32::MAX)) as u32;
        self.next = (self.next + 1) % WINDOW;
        self.filled = (self.filled + 1).min(WINDOW);
        if self.realtime {
            if self.count(|us| us > LONG_RENDER.as_micros() as u32) < DEMOTE_LONG_TICKS {
                return None;
            }
            // A promotion that failed quickly: hold the next one back.
            if self.promoted_at.is_some_and(|at| now.duration_since(at) < STABLE_AFTER) {
                self.hold_until = Some(now + self.hold_off);
                self.hold_off = (self.hold_off * 2).min(MAX_HOLD_OFF);
            } else {
                self.hold_off = FIRST_HOLD_OFF;
            }
            self.realtime = false;
            self.clear();
            return Some(PoolChange::Demoted);
        }
        if self.filled < WINDOW || self.hold_until.is_some_and(|until| now < until) {
            return None;
        }
        if self.count(|us| us <= FIT_RENDER.as_micros() as u32) < PROMOTE_FIT_TICKS {
            return None;
        }
        self.realtime = true;
        self.promoted_at = Some(now);
        self.clear();
        Some(PoolChange::Promoted)
    }

    /// Renders in the window that satisfy `f`.
    fn count(&self, f: impl Fn(u32) -> bool) -> usize {
        self.ring[..self.filled].iter().filter(|&&us| f(us)).count()
    }

    /// Empties the window.
    fn clear(&mut self) {
        self.next = 0;
        self.filled = 0;
    }
}

impl Default for PoolGovernor {
    fn default() -> Self {
        Self::new()
    }
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Duration = Duration::from_millis(1);
    const TICK: Duration = Duration::from_millis(16);

    /// Feeds `n` ticks of `render` from `*now`; returns the changes.
    fn run(g: &mut PoolGovernor, now: &mut Instant, n: usize, render: impl Fn(usize) -> Duration) -> Vec<(usize, PoolChange)> {
        let mut changes = Vec::new();
        for i in 0..n {
            *now += TICK;
            if let Some(c) = g.decide(render(i), *now) {
                changes.push((i, c));
            }
        }
        changes
    }

    #[test]
    fn a_show_that_fits_stays_real_time() {
        let mut now = Instant::now();
        let mut g = PoolGovernor::new();
        // 31 long renders in every window of 64 stay below the threshold.
        let changes = run(&mut g, &mut now, 10_000, |i| if i % 64 < 31 { 20 * MS } else { 11 * MS });
        assert!(changes.is_empty(), "{changes:?}");
        assert!(g.is_realtime());
    }

    #[test]
    fn an_over_budget_show_leaves_real_time_once_and_never_flaps() {
        let mut now = Instant::now();
        let mut g = PoolGovernor::new();
        // 4 plugins at 1M: ~18 ms on the normal pool, 22 ms on real time.
        let changes = run(&mut g, &mut now, 31, |_| 22 * MS);
        assert!(changes.is_empty());
        assert_eq!(run(&mut g, &mut now, 1, |_| 22 * MS), vec![(0, PoolChange::Demoted)]);
        // Ten minutes on the normal pool (with jitter, some renders short): no retry.
        let changes = run(&mut g, &mut now, 37_500, |i| if i % 4 == 0 { 11 * MS } else { 18 * MS });
        assert!(changes.is_empty(), "{changes:?}");
        assert!(!g.is_realtime());
    }

    #[test]
    fn a_load_spike_demotes_and_the_show_comes_back_when_it_fits() {
        let mut now = Instant::now();
        let mut g = PoolGovernor::new();
        assert!(run(&mut g, &mut now, 1_000, |_| 11 * MS).is_empty());
        // One second of a loaded Mac: demoted after 32 long renders.
        let changes = run(&mut g, &mut now, 64, |_| 30 * MS);
        assert_eq!(changes, vec![(31, PoolChange::Demoted)]);
        // The spike lasts 32 more ticks on the normal pool, then the show
        // fits again (2 plugins at 1M: ~10 ms on 8 workers, some long):
        // promoted once the spike has left the window.
        assert!(run(&mut g, &mut now, 32, |_| 30 * MS).is_empty());
        let changes = run(&mut g, &mut now, 200, |i| if i % 8 == 0 { 20 * MS } else { 10 * MS });
        assert_eq!(changes.len(), 1, "{changes:?}");
        assert_eq!(changes[0].1, PoolChange::Promoted);
        assert!((48..=63).contains(&changes[0].0), "{changes:?}");
        assert!(g.is_realtime());
    }

    #[test]
    fn a_show_at_the_edge_is_held_back_with_growing_hold_off() {
        let mut now = Instant::now();
        let mut g = PoolGovernor::new();
        // Fits on the normal pool (10 ms), not on real time (16 ms).
        let render = |g: &PoolGovernor| if g.is_realtime() { 16 * MS } else { 10 * MS };
        let mut changes = Vec::new();
        for _ in 0..(20 * 60 * 1_000 / 16) {
            now += TICK;
            if let Some(c) = g.decide(render(&g), now) {
                changes.push((now, c));
            }
        }
        // Start demote + promote/demote pairs with hold-offs 30, 60, 120, 240, 480, 600 s.
        let promotions: Vec<Instant> = changes.iter().filter(|c| c.1 == PoolChange::Promoted).map(|c| c.0).collect();
        assert!(promotions.len() <= 6, "{} promotions in 20 min", promotions.len());
        for pair in promotions.windows(2).skip(1) {
            assert!(pair[1].duration_since(pair[0]) >= FIRST_HOLD_OFF * 2, "{:?}", pair[1].duration_since(pair[0]));
        }
    }

    #[test]
    fn a_show_change_re_evaluates() {
        let mut now = Instant::now();
        let mut g = PoolGovernor::new();
        // Over budget: demoted, stays.
        run(&mut g, &mut now, 64, |_| 22 * MS);
        assert!(!g.is_realtime());
        assert!(run(&mut g, &mut now, 1_000, |_| 18 * MS).is_empty());
        // A lighter show arrives: half a window of old renders is discarded,
        // the new show's renders alone promote after one full window.
        run(&mut g, &mut now, 32, |_| 18 * MS);
        g.show_changed();
        let changes = run(&mut g, &mut now, 100, |_| 9 * MS);
        assert_eq!(changes, vec![(63, PoolChange::Promoted)]);
        // A show change lifts a hold-off: fail a promotion quickly …
        run(&mut g, &mut now, 64, |_| 22 * MS);
        assert!(!g.is_realtime());
        assert!(run(&mut g, &mut now, 1_000, |_| 9 * MS).is_empty(), "held back");
        // … the next sync of a show that fits promotes at once.
        g.show_changed();
        assert_eq!(run(&mut g, &mut now, 64, |_| 9 * MS), vec![(63, PoolChange::Promoted)]);
    }

    #[test]
    fn a_show_change_in_real_time_keeps_the_window() {
        let mut now = Instant::now();
        let mut g = PoolGovernor::new();
        // Frequent syncs (a dragged parameter) do not keep an overloaded show on real time.
        let mut changes = Vec::new();
        for i in 0..64 {
            if i % 4 == 0 {
                g.show_changed();
            }
            now += TICK;
            changes.extend(g.decide(22 * MS, now));
        }
        assert_eq!(changes, vec![PoolChange::Demoted]);
    }
}
