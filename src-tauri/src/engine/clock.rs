//! Wall clock of the engine host, injectable for tests.
//!
//! The web worker computes every frame from `Date.now()`: elapsed time since
//! the clock epoch, the delta to the previous frame and the highlight's wall
//! clock. The native host does the same through [`WallClock`], so a test can
//! drive the tick loop with exact, reproducible times. Frame *scheduling*
//! uses the monotonic `Instant` instead (`timer.rs`).

#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(test)]
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

/// Source of the wall clock in ms since the Unix epoch.
pub trait WallClock: Send + Sync {
    /// Current wall clock, whole ms like `Date.now()`.
    fn now_ms(&self) -> f64;
}

/// The system clock, truncated to whole ms (`Date.now()`).
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl WallClock for SystemClock {
    fn now_ms(&self) -> f64 {
        system_now_ms()
    }
}

/// `Date.now()` equivalent (whole ms since the Unix epoch).
pub fn system_now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

/// A clock that only moves when told to (tests).
#[cfg(test)]
#[derive(Debug, Default, Clone)]
pub struct ManualClock {
    ms: Arc<AtomicU64>,
}

#[cfg(test)]
impl ManualClock {
    /// A clock at `start_ms`.
    pub fn new(start_ms: f64) -> Self {
        let c = Self::default();
        c.set(start_ms);
        c
    }

    /// Sets the time.
    pub fn set(&self, ms: f64) {
        self.ms.store(ms.to_bits(), Ordering::SeqCst);
    }
}

#[cfg(test)]
impl WallClock for ManualClock {
    fn now_ms(&self) -> f64 {
        f64::from_bits(self.ms.load(Ordering::SeqCst))
    }
}
