//! Keeps macOS from throttling the output (ADR 0005 D6).
//!
//! - [`OutputActivity`]: `NSProcessInfo beginActivityWithOptions:reason:`
//!   with `NSActivityUserInitiated | NSActivityLatencyCritical` while at
//!   least one output sink runs, so App Nap neither coalesces the engine
//!   thread's timers nor throttles the process with the window hidden. Ended
//!   (`endActivity:`) when the last sink goes away.
//! - [`raise_thread_priority`]: the engine thread runs at the
//!   user-interactive QoS class with the Mach time-constraint policy, so the
//!   scheduler wakes it on time even under heavy load.
//! - [`configure_engine_pools`], [`raise_output_thread`]: the render workers
//!   and the Art-Net output thread get the time-constraint policy too, with
//!   computation budgets and two cores left free (*Real-time policy* below;
//!   `PM_ENGINE_RT=0` turns it off).
//!
//! Both are no-ops on other platforms.

/// An App Nap opt-out that is held while output runs.
#[derive(Default)]
pub struct OutputActivity {
    #[cfg(target_os = "macos")]
    token: Option<objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2::runtime::NSObjectProtocol>>>,
}

impl OutputActivity {
    /// True while the activity is held.
    #[cfg(test)]
    pub fn is_active(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            self.token.is_some()
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }

    /// Begins or ends the activity (idempotent).
    pub fn set_active(&mut self, active: bool) {
        #[cfg(target_os = "macos")]
        {
            use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
            match (active, self.token.take()) {
                (true, None) => {
                    let reason = NSString::from_str("Pixelmapper real-time DMX output");
                    let options = NSActivityOptions::UserInitiated | NSActivityOptions::LatencyCritical;
                    self.token = Some(NSProcessInfo::processInfo().beginActivityWithOptions_reason(options, &reason));
                }
                (false, Some(token)) => {
                    // SAFETY: `token` is the object `beginActivityWithOptions:reason:` returned.
                    unsafe { NSProcessInfo::processInfo().endActivity(&token) };
                }
                (_, kept) => self.token = kept,
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = active;
    }
}

impl Drop for OutputActivity {
    fn drop(&mut self) {
        self.set_active(false);
    }
}

/// Raises the calling thread's scheduling for periodic real-time work
/// (macOS): user-interactive QoS, plus the Mach time-constraint policy that
/// audio threads use (`period`, at most `computation` CPU time per period,
/// finished within `period`). A thread that exceeds its computation budget
/// is demoted by the kernel to normal scheduling, so a slow frame cannot
/// starve the system. Returns true when the time-constraint policy is set.
pub fn raise_thread_priority(period: std::time::Duration, computation: std::time::Duration) -> bool {
    #[cfg(target_os = "macos")]
    {
        mac::set_qos_user_interactive();
        mac::set_time_constraint(period, computation)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (period, computation);
        false
    }
}

/// Raises the Art-Net output thread (`sinks/output_runtime.rs`, macOS):
/// user-interactive QoS plus the time-constraint policy (period 16 ms,
/// [`OUTPUT_COMPUTATION`]), so it is served next to the real-time render
/// workers instead of after them. Without real time (`PM_ENGINE_RT=0`) only
/// the QoS class is raised.
pub fn raise_output_thread() {
    #[cfg(target_os = "macos")]
    {
        mac::set_qos_user_interactive();
        if realtime() {
            mac::set_time_constraint(super::timer::FRAME_PERIOD, OUTPUT_COMPUTATION);
        }
    }
}

/// User-interactive QoS for the calling thread (tests: a probe at the
/// class of the app's UI threads).
#[cfg(test)]
pub fn set_user_interactive_qos() {
    #[cfg(target_os = "macos")]
    mac::set_qos_user_interactive();
}

// ── Real-time policy ─────────────────────────────────
//
// Render workers and the Art-Net output thread run with the Mach
// time-constraint policy by default (macOS). Measured with the 1M native show
// (architecture/performance-baseline.md → *Running engine at 1M*): workers
// at user-interactive QoS were preempted by other processes (frame interval
// p99 40–290 ms); real-time workers hold 16.0 ms, and with the Art-Net path
// on its own real-time thread the output keeps its full rate.
//
// Why this cannot freeze the Mac:
// - idle workers block: rayon parks a worker on a condition variable after
//   32 rounds of `yield_now` without work (`swtch_pri`, which depresses the
//   caller's priority, so even those rounds let other threads run); frames
//   below the parallel thresholds (`par::MIN_CHUNK`, 8,192 plugin samples)
//   run on the engine thread alone and wake no worker;
// - every real-time thread has a computation budget per 16 ms period; the
//   kernel preempts a thread that exceeds it and demotes threads that keep
//   exceeding it (fail-safe) to normal scheduling;
// - the pool leaves [`FREE_CORES`] cores to the rest of the system (the
//   output thread, the UI, other apps);
// - a show the pool cannot render within the frame (workers would then be
//   busy without pause) demotes the workers to normal scheduling until a
//   retry shows that frames fit again (`pool_governor.rs`).

/// Cores left free by the real-time render pool.
pub const FREE_CORES: usize = 2;
/// Computation budget of a real-time render worker per 16 ms period.
pub const POOL_COMPUTATION: std::time::Duration = std::time::Duration::from_millis(8);
/// Computation budget of the Art-Net output thread per 16 ms period (one
/// frame set at 1M channels: ~2,000 `sendto`, ~5–7 ms on one core).
pub const OUTPUT_COMPUTATION: std::time::Duration = std::time::Duration::from_millis(8);

/// True unless `PM_ENGINE_RT=0` (or `off`) turns the time-constraint policy
/// off for the render pool and the output thread (debugging; the engine
/// thread keeps its own).
pub fn realtime() -> bool {
    !std::env::var("PM_ENGINE_RT").is_ok_and(|v| v == "0" || v == "off")
}

// ── Render thread pool ───────────────────────────────

/// Render worker threads: every core but [`FREE_CORES`] with real time (6
/// on an M3: the render wall time is the same as with 8, efficiency cores add
/// little to a frame that waits for its slowest chunk), one per core without
/// (`PM_ENGINE_RT=0`, the former default). `PM_ENGINE_THREADS` overrides it.
pub fn render_threads() -> usize {
    if let Some(n) = std::env::var("PM_ENGINE_THREADS").ok().and_then(|v| v.parse::<usize>().ok()).filter(|&n| n > 0) {
        return n;
    }
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let free = if realtime() { FREE_CORES } else { 0 };
    cores.saturating_sub(free).max(2)
}

/// Sizes the engine's render pool and sets up its threads (once per
/// process, before the first frame): render workers at user-interactive QoS
/// with the time-constraint policy (see *Real-time policy*), the background
/// pool (layout jobs) at utility QoS so it never takes cores from a frame.
pub fn configure_engine_pools() {
    use rs_engine_core::engine::par::{configure, PoolConfig, PoolRole};
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        // `PM_ENGINE_THREADS=default`: rayon's own pool (before/after measurements).
        if std::env::var("PM_ENGINE_THREADS").is_ok_and(|v| v == "default") {
            return;
        }
        let threads = render_threads();
        // `PM_ENGINE_POOL_RT=<ms>` (measurements): another computation budget.
        let budget = std::env::var("PM_ENGINE_POOL_RT").ok().and_then(|v| v.parse::<u64>().ok()).filter(|&ms| ms > 0).map_or(POOL_COMPUTATION, std::time::Duration::from_millis);
        let rt = realtime().then_some(budget);
        let setup = std::sync::Arc::new(move |role: PoolRole| {
            #[cfg(target_os = "macos")]
            match role {
                PoolRole::Render => {
                    mac::set_qos_user_interactive();
                    if let Some(budget) = rt {
                        // Registered for the governor, which demotes and
                        // re-promotes the workers (`pool_governor.rs`).
                        super::pool_governor::register_worker(mac::current_thread_port(), budget);
                    }
                }
                PoolRole::Background => mac::set_qos_utility(),
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (role, rt);
        });
        // A pool built before (tests in one process) stays as it is.
        if let Err(e) = configure(PoolConfig { render_threads: threads, background_threads: 2, setup: Some(setup) }) {
            eprintln!("[engine] render pool already running ({e}); keeping it");
        }
    });
}

/// Minimal libSystem / Mach FFI for the engine thread's scheduling.
#[cfg(target_os = "macos")]
pub(crate) mod mac {
    use std::time::Duration;

    /// `QOS_CLASS_USER_INTERACTIVE` from `<sys/qos.h>`.
    const QOS_CLASS_USER_INTERACTIVE: u32 = 0x21;
    /// `QOS_CLASS_UTILITY` from `<sys/qos.h>`.
    const QOS_CLASS_UTILITY: u32 = 0x11;
    /// `THREAD_TIME_CONSTRAINT_POLICY` from `<mach/thread_policy.h>`.
    const THREAD_TIME_CONSTRAINT_POLICY: u32 = 2;
    /// `THREAD_TIME_CONSTRAINT_POLICY_COUNT` (number of `u32` fields).
    const THREAD_TIME_CONSTRAINT_POLICY_COUNT: u32 = 4;
    /// `THREAD_STANDARD_POLICY` (time sharing) and its count (no data).
    const THREAD_STANDARD_POLICY: u32 = 1;

    /// `thread_time_constraint_policy_data_t` (times in Mach absolute units).
    #[repr(C)]
    struct TimeConstraintPolicy {
        period: u32,
        computation: u32,
        constraint: u32,
        preemptible: u32,
    }

    /// `mach_timebase_info_data_t`.
    #[repr(C)]
    #[derive(Default)]
    struct TimebaseInfo {
        numer: u32,
        denom: u32,
    }

    unsafe extern "C" {
        fn pthread_set_qos_class_self_np(qos_class: u32, relative_priority: i32) -> i32;
        fn mach_thread_self() -> u32;
        fn mach_task_self() -> u32;
        fn mach_port_deallocate(task: u32, name: u32) -> i32;
        fn mach_timebase_info(info: *mut TimebaseInfo) -> i32;
        fn thread_policy_set(thread: u32, flavor: u32, policy_info: *const u32, count: u32) -> i32;
    }

    /// Utility QoS for the current thread (background builds).
    pub fn set_qos_utility() {
        // SAFETY: plain libSystem call on the current thread with valid constants.
        unsafe { pthread_set_qos_class_self_np(QOS_CLASS_UTILITY, 0) };
    }

    /// User-interactive QoS for the current thread.
    pub fn set_qos_user_interactive() {
        // SAFETY: plain libSystem call on the current thread with valid constants.
        let rc = unsafe { pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0) };
        if rc != 0 {
            eprintln!("[engine] could not raise the engine thread's QoS class (error {rc})");
        }
    }

    /// Time-constraint (real-time) policy for the current thread.
    pub fn set_time_constraint(period: Duration, computation: Duration) -> bool {
        // SAFETY: the thread port from `mach_thread_self` is released afterwards.
        unsafe {
            let thread = mach_thread_self();
            let ok = set_time_constraint_on(thread, period, computation);
            mach_port_deallocate(mach_task_self(), thread);
            ok
        }
    }

    /// The calling thread's Mach port, kept for later policy changes from
    /// other threads (never released: for threads that live as long as the
    /// process, the render workers).
    pub fn current_thread_port() -> u32 {
        // SAFETY: plain Mach call; the send right is deliberately kept.
        unsafe { mach_thread_self() }
    }

    /// Time-constraint policy for the thread `port`.
    pub fn set_time_constraint_on(port: u32, period: Duration, computation: Duration) -> bool {
        let mut tb = TimebaseInfo::default();
        // SAFETY: `tb` is a valid out pointer.
        if unsafe { mach_timebase_info(&mut tb) } != 0 || tb.numer == 0 {
            return false;
        }
        // ns → Mach absolute time units.
        let abs = |d: Duration| (d.as_nanos() * u128::from(tb.denom) / u128::from(tb.numer)).min(u128::from(u32::MAX)) as u32;
        let policy = TimeConstraintPolicy { period: abs(period), computation: abs(computation), constraint: abs(period), preemptible: 1 };
        // SAFETY: the policy struct has the documented layout and count.
        let rc = unsafe { thread_policy_set(port, THREAD_TIME_CONSTRAINT_POLICY, &policy as *const TimeConstraintPolicy as *const u32, THREAD_TIME_CONSTRAINT_POLICY_COUNT) };
        if rc != 0 {
            eprintln!("[engine] time-constraint scheduling unavailable (kern_return {rc})");
        }
        rc == 0
    }

    /// Back to time-sharing (normal) scheduling for the thread `port`; its
    /// QoS class stays.
    pub fn set_standard_policy_on(port: u32) -> bool {
        let none = 0u32;
        // SAFETY: the standard policy carries no data (count 0).
        unsafe { thread_policy_set(port, THREAD_STANDARD_POLICY, &none, 0) == 0 }
    }
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn activity_begins_and_ends() {
        let mut a = OutputActivity::default();
        assert!(!a.is_active());
        a.set_active(true);
        a.set_active(true);
        assert_eq!(a.is_active(), cfg!(target_os = "macos"));
        a.set_active(false);
        assert!(!a.is_active());
    }
}
