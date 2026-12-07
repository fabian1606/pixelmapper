//! Native engine host (ADR 0005 D4, D6; phase P5).
//!
//! The desktop twin of the web engine worker: `rs-engine-core` compiled
//! natively with the wasmtime plugin runtime, rendered on a dedicated thread
//! with deadline scheduling, and real-time output sinks fed from that
//! thread without any JavaScript in the frame path. The webview gets
//! flow-controlled previews and events over one Tauri `Channel`.
//!
//! - `core`: the engine state machine (worker message handling + `renderFrame`)
//! - `runner`: the engine thread (commands, frame loop, panic recovery)
//! - `timer`, `activity`: deadlines, jitter statistics, App Nap opt-out,
//!   real-time policy of the engine thread, render pool and output thread
//! - `pool_governor`: demotes the real-time render pool while frames overrun
//! - `stages`: per-tick stage timings (`PM_ENGINE_STAGES=1`, tests)
//! - `preview`, `ui`: preview encoding / flow control, delivery to the webview
//! - `sinks`: output sinks (Art-Net on the in-process bridge)
//! - `command`, `ipc`: Tauri commands and the decoding of their arguments
//! - `events`: the event union sent to the UI
//!
//! See `architecture/engine.md` → *Native engine host*.

pub mod activity;
pub mod clock;
pub mod command;
pub mod core;
pub mod events;
pub mod ipc;
pub mod pool_governor;
pub mod preview;
pub mod runner;
pub mod sinks;
pub mod stages;
pub mod timer;
pub mod ui;

#[cfg(test)]
mod tests;

pub use ipc::NativeEngine;
