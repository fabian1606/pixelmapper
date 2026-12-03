//! Native Art-Net sink: the bridge-session half.
//!
//! One task per [`ArtNetOutput`](super::artnet::ArtNetOutput), on the
//! engine's real-time output thread (`output_runtime.rs`), opens a client
//! session on the in-process bridge core (`pmnet_bridge::bridge`, the same
//! core `artnet.rs` serves to the webview), does the contract handshake and
//! then forwards what the engine thread puts into the [`FrameSlot`]: the
//! `dmxRoutes` table first, then the latest frame set. The session's own
//! `DmxRouter` limits each route to the node's RefreshRate and refreshes
//! idle routes every second, exactly as for the TypeScript connector.
//!
//! A closed session (bridge shutdown, slow-client close) is reported as a
//! non-fatal `sink.error` and reopened after [`RECONNECT_DELAY`]; the table
//! is re-sent on the new session. Dropping the output closes the slot, and
//! the task closes its session (the bridge stops sending for it).
//!
//! **Buffer recycling.** The bridge takes each frame set as an owned
//! `Bytes` (zero-copy from the `Vec`) and keeps slices of it (`DmxRouter`:
//! last/pending data per route) until newer data replaces them. The task
//! keeps a handle to the last few frame sets it handed over; once the bridge
//! has released one (its handle is the only one left), the ~1 MB buffer goes
//! back to the slot and the engine thread writes the next frame set into it
//! instead of allocating a new one.

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use pmnet_bridge::backend::NetBackend;
use pmnet_bridge::bridge::{Bridge, ClientInfo, Outgoing, OutgoingRx};
use bytes::Bytes;
use serde_json::Value;

use super::artnet::FrameSlot;
use super::output_runtime::output_runtime;
use super::Emit;
use crate::engine::clock::system_now_ms;
use crate::engine::events::EngineEvent;

/// Wait before a closed bridge session is reopened.
pub const RECONNECT_DELAY: Duration = Duration::from_secs(1);
/// Contract version the sink speaks (`hello.protocol`).
pub const BRIDGE_PROTOCOL: &str = "1.0.0";
/// Frame sets the task watches for release by the bridge; older ones are
/// left to the bridge (freed there, not recycled).
pub const RETIRED_FRAMES: usize = 4;

/// Starts bridge sessions for Art-Net outputs (injectable for tests).
pub trait ArtNetLink: Send + Sync {
    /// Spawns the session task that drains `slot`; transport errors go to `emit`.
    fn start(&self, slot: Arc<FrameSlot>, emit: Emit);
}

/// Resolves the bridge lazily (the app creates it on first use).
pub type BridgeSource<B> = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Bridge<B>> + Send>> + Send + Sync>;

/// [`ArtNetLink`] on a bridge core: the bridge is resolved on `runtime` (the
/// app's), the session loop and the bridge session it opens run on the
/// engine's output thread (`output_runtime.rs`).
pub struct BridgeLink<B: NetBackend> {
    /// Runtime the bridge is resolved (and created) on.
    runtime: tokio::runtime::Handle,
    bridge: BridgeSource<B>,
}

impl<B: NetBackend> BridgeLink<B> {
    /// A link to the bridge `bridge` resolves on `runtime`; sessions run on the output thread.
    pub fn new(runtime: tokio::runtime::Handle, bridge: BridgeSource<B>) -> Self {
        Self { runtime, bridge }
    }

    /// A link to an existing bridge.
    #[cfg(test)]
    pub fn with_bridge(runtime: tokio::runtime::Handle, bridge: Bridge<B>) -> Self {
        Self::new(runtime, Arc::new(move || {
            let b = bridge.clone();
            Box::pin(async move { b })
        }))
    }
}

impl<B: NetBackend> ArtNetLink for BridgeLink<B> {
    fn start(&self, slot: Arc<FrameSlot>, emit: Emit) {
        let source = Arc::clone(&self.bridge);
        let output = output_runtime();
        // The bridge is resolved (and created on first use) on its own
        // runtime; the session loop runs on the output thread, so the bridge
        // session it opens (`tokio::spawn` in `connect`) runs there too.
        self.runtime.spawn(async move {
            let bridge = source().await;
            output.spawn(run(bridge, slot, emit));
        });
    }
}

/// `sink.error` for every connector of the output.
fn report(slot: &FrameSlot, emit: &Emit, message: &str, fatal: bool) {
    let at = system_now_ms();
    for connector_id in slot.connectors() {
        emit(EngineEvent::SinkError { connector_id, message: message.to_string(), fatal, at });
    }
}

/// The session loop (reconnects until the slot is closed).
async fn run<B: NetBackend>(bridge: Bridge<B>, slot: Arc<FrameSlot>, emit: Emit) {
    loop {
        let (session, outgoing) = bridge.connect(ClientInfo::new("engine"));
        let drain = tokio::spawn(drain(outgoing, Arc::clone(&slot), Arc::clone(&emit)));
        let hello = serde_json::json!({
            "type": "hello", "id": 1, "client": "pixelmapper-engine",
            "clientVersion": env!("CARGO_PKG_VERSION"), "protocol": BRIDGE_PROTOCOL,
        });
        let mut open = session.handle_text(&hello.to_string()).await.is_ok();
        // Every session starts with an empty table.
        slot.mark_routes_dirty();
        let mut next_id: u64 = 2;
        // Handles of frame sets handed to the bridge, oldest first (recycling, see module comment).
        let mut retired = VecDeque::new();
        while open {
            let work = slot.take();
            if work.closed {
                session.close();
                drain.abort();
                return;
            }
            let idle = work.routes.is_none() && work.frame.is_none();
            if let Some(routes) = work.routes {
                let cmd = format!(r#"{{"type":"dmxRoutes","id":{next_id},"routes":{routes}}}"#);
                next_id += 1;
                open = session.handle_text(&cmd).await.is_ok();
            }
            if let (true, Some(frame)) = (open, work.frame) {
                // Vec → Bytes takes the allocation over without copying.
                let shared = Bytes::from(frame);
                if retired.len() == RETIRED_FRAMES {
                    retired.pop_front();
                }
                retired.push_back(shared.clone());
                open = session.handle_binary(shared).await.is_ok();
                if open {
                    slot.record_send(system_now_ms());
                }
            }
            // Buffers the bridge has released (only our handle left) go back to the engine thread.
            let mut i = 0;
            while i < retired.len() {
                if retired[i].is_unique() {
                    if let Some(Ok(buffer)) = retired.remove(i).map(|b| b.try_into_mut()) {
                        slot.recycle(buffer.into());
                    }
                } else {
                    i += 1;
                }
            }
            if open && idle {
                tokio::select! {
                    _ = slot.changed() => {}
                    _ = session.closed() => open = false,
                }
            }
        }
        drain.abort();
        if slot.is_closed() {
            return;
        }
        report(&slot, &emit, "Art-Net bridge session closed; reconnecting", false);
        tokio::time::sleep(RECONNECT_DELAY).await;
    }
}

/// Reads what the bridge sends: errors become `sink.error`, everything else
/// (node events, results) is discarded. Draining is required: a full
/// outbound queue makes the bridge close the session (4003).
async fn drain(mut outgoing: OutgoingRx, slot: Arc<FrameSlot>, emit: Emit) {
    while let Some(msg) = outgoing.recv().await {
        match msg {
            Outgoing::Text(text) => {
                let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
                if v["type"] == "error" {
                    let message = v["message"].as_str().unwrap_or("unknown error");
                    let code = v["code"].as_str().unwrap_or("error");
                    report(&slot, &emit, &format!("Art-Net bridge refused a command ({code}): {message}"), false);
                }
            }
            Outgoing::Close { code, reason } => {
                report(&slot, &emit, &format!("Art-Net bridge closed the session ({code} {reason})"), false);
            }
        }
    }
}
