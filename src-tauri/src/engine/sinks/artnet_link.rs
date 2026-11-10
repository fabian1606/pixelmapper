//! Native Art-Net sink: the bridge-session half.
//!
//! One task per [`ArtNetOutput`](super::artnet::ArtNetOutput) opens a client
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

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use pmnet_bridge::backend::NetBackend;
use pmnet_bridge::bridge::{Bridge, ClientInfo, Outgoing, OutgoingRx};
use serde_json::Value;

use super::artnet::FrameSlot;
use super::Emit;
use crate::engine::clock::system_now_ms;
use crate::engine::events::EngineEvent;

/// Wait before a closed bridge session is reopened.
pub const RECONNECT_DELAY: Duration = Duration::from_secs(1);
/// Contract version the sink speaks (`hello.protocol`).
pub const BRIDGE_PROTOCOL: &str = "1.0.0";

/// Starts bridge sessions for Art-Net outputs (injectable for tests).
pub trait ArtNetLink: Send + Sync {
    /// Spawns the session task that drains `slot`; transport errors go to `emit`.
    fn start(&self, slot: Arc<FrameSlot>, emit: Emit);
}

/// Resolves the bridge lazily (the app creates it on first use).
pub type BridgeSource<B> = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Bridge<B>> + Send>> + Send + Sync>;

/// [`ArtNetLink`] on a bridge core, with its tasks on a Tokio runtime.
pub struct BridgeLink<B: NetBackend> {
    runtime: tokio::runtime::Handle,
    bridge: BridgeSource<B>,
}

impl<B: NetBackend> BridgeLink<B> {
    /// A link whose sessions run on `runtime` and connect to the bridge `bridge` resolves to.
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
        self.runtime.spawn(async move {
            let bridge = source().await;
            run(bridge, slot, emit).await;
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
                open = session.handle_binary(frame).await.is_ok();
                if open {
                    slot.record_send(system_now_ms());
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
