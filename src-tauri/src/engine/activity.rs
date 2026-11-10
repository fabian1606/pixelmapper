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

/// Minimal libSystem / Mach FFI for the engine thread's scheduling.
#[cfg(target_os = "macos")]
mod mac {
    use std::time::Duration;

    /// `QOS_CLASS_USER_INTERACTIVE` from `<sys/qos.h>`.
    const QOS_CLASS_USER_INTERACTIVE: u32 = 0x21;
    /// `THREAD_TIME_CONSTRAINT_POLICY` from `<mach/thread_policy.h>`.
    const THREAD_TIME_CONSTRAINT_POLICY: u32 = 2;
    /// `THREAD_TIME_CONSTRAINT_POLICY_COUNT` (number of `u32` fields).
    const THREAD_TIME_CONSTRAINT_POLICY_COUNT: u32 = 4;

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
        let mut tb = TimebaseInfo::default();
        // SAFETY: `tb` is a valid out pointer.
        if unsafe { mach_timebase_info(&mut tb) } != 0 || tb.numer == 0 {
            return false;
        }
        // ns → Mach absolute time units.
        let abs = |d: Duration| (d.as_nanos() * u128::from(tb.denom) / u128::from(tb.numer)).min(u128::from(u32::MAX)) as u32;
        let policy = TimeConstraintPolicy { period: abs(period), computation: abs(computation), constraint: abs(period), preemptible: 1 };
        // SAFETY: the policy struct has the documented layout and count; the
        // thread port from `mach_thread_self` is released afterwards.
        unsafe {
            let thread = mach_thread_self();
            let rc = thread_policy_set(thread, THREAD_TIME_CONSTRAINT_POLICY, &policy as *const TimeConstraintPolicy as *const u32, THREAD_TIME_CONSTRAINT_POLICY_COUNT);
            mach_port_deallocate(mach_task_self(), thread);
            if rc != 0 {
                eprintln!("[engine] time-constraint scheduling unavailable (kern_return {rc})");
            }
            rc == 0
        }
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
