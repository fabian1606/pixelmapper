//! The engine's own output thread for Art-Net sessions.
//!
//! The Art-Net path (our session task in `artnet_link.rs` and the bridge
//! session it opens, whose task calls the backend's `send_dmx`: one
//! `sendto` per ArtDmx, ~2,000 per 22.7 ms at 1M channels) used to run on
//! Tauri's global Tokio runtime at default QoS. With real-time render
//! workers those threads only got the cores' leftovers next to the rest of
//! the system, so frame sets and the bridge's 44 Hz refresh deadlines were
//! served late (performance-baseline.md → *Running engine at 1M*).
//!
//! Here every session runs on one dedicated current-thread runtime, driven
//! by the thread `pm-artnet-out`, whose scheduling is raised like the
//! engine's (`activity::raise_output_thread`). The bridge's session task is
//! spawned by `Bridge::connect` with `tokio::spawn`, so opening the session
//! from a task of this runtime puts the bridge's DMX routing and sending on
//! this thread too. The bridge itself (hub, backend sockets) stays on the
//! runtime that created it.

use std::sync::OnceLock;

use tokio::runtime::{Builder, Handle};

/// Handle of the output runtime (created on first use, lives for the process).
pub fn output_runtime() -> Handle {
    static HANDLE: OnceLock<Handle> = OnceLock::new();
    HANDLE
        .get_or_init(|| {
            let rt = Builder::new_current_thread().enable_all().build().expect("Art-Net output runtime");
            let handle = rt.handle().clone();
            std::thread::Builder::new()
                .name("pm-artnet-out".into())
                .spawn(move || {
                    crate::engine::activity::raise_output_thread();
                    // Drives every task spawned on the handle, forever.
                    rt.block_on(std::future::pending::<()>());
                })
                .expect("Art-Net output thread");
            handle
        })
        .clone()
}
