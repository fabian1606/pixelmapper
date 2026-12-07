//! Native `serial-esp` sink (ADR 0005 D6, P6): ESP32 serial DMX nodes
//! (`encoding: 'esp-dmx'`) and the ESP-NOW USB bridge (`esp-color`).
//!
//! **Port tokens.** The spec's `portToken` names the connection the connector
//! opened. On the desktop the platform serial API sets it to
//! `native-serial:<handle>` (`SerialConnection.portToken`, API 1.9), the
//! handle of `serial_open`. Handles are never reused, so a reopened port gets
//! a new token and a stale token resolves to nothing. A [`SerialResolver`]
//! (the app's `SerialPorts`, or a test table) turns the token into the port's
//! [`SerialWriter`]; an unresolvable token is a fatal `sink.error`.
//!
//! **Lifecycle.** One writer thread per connector (`serial_port_writer.rs`).
//! A spec update with the same token keeps the thread (and its universe map
//! state); a new token starts a new one; a spec that disappears (connector
//! closed, flashing firmware) drops the thread, which stops before its next
//! write. A port that goes away mid-run is reported fatal by the thread and
//! the sink no longer counts as active.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;

use super::esp_protocol::{encode_dmx_frames, unaddressable_universes, ColorChannels, ColorEncoder, MAX_ESP_UNIVERSE};
use super::serial_port_writer::{Job, PortWriterThread};
use super::{Emit, SinkStats};
use crate::engine::clock::system_now_ms;
use crate::engine::events::EngineEvent;
use crate::serial::{SerialPorts, SerialWriter};

// ── Spec (`SerialEsp*SinkSpec` in output-sinks.ts) ───

/// `{ kind: 'serial-esp', encoding, portToken, … }`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "encoding", rename_all = "kebab-case")]
pub enum SerialEspSinkSpec {
    /// USB serial DMX node.
    #[serde(rename_all = "camelCase")]
    EspDmx {
        /// Connection token (see module comment).
        port_token: String,
        /// Universe per mapped output, in output order.
        universes: Vec<u32>,
    },
    /// ESP-NOW USB bridge.
    #[serde(rename_all = "camelCase")]
    EspColor {
        /// Connection token (see module comment).
        port_token: String,
        /// The fixture's color channels.
        channels: ColorChannels,
        /// Resend interval of an unchanged color.
        heartbeat_ms: f64,
    },
}

impl SerialEspSinkSpec {
    /// The connection token.
    pub fn port_token(&self) -> &str {
        match self {
            Self::EspDmx { port_token, .. } | Self::EspColor { port_token, .. } => port_token,
        }
    }
}

// ── Token resolution ─────────────────────────────────

/// Resolves a `portToken` to the writer of the open port.
pub trait SerialResolver: Send + Sync {
    /// The writer, or why the token does not name an open port.
    fn resolve(&self, token: &str) -> Result<SerialWriter, String>;
}

impl SerialResolver for SerialPorts {
    fn resolve(&self, token: &str) -> Result<SerialWriter, String> {
        self.writer_by_token(token).ok_or_else(|| format!("serial port {token:?} is not open in the desktop app (closed, unplugged or not a native port token)"))
    }
}

// ── One sink ─────────────────────────────────────────

/// Per-frame encoding state of one sink.
enum Encoder {
    Dmx { universes: Vec<u32> },
    Color(ColorEncoder),
}

impl Encoder {
    fn from_spec(spec: &SerialEspSinkSpec) -> Self {
        match spec {
            SerialEspSinkSpec::EspDmx { universes, .. } => Self::Dmx { universes: universes.clone() },
            SerialEspSinkSpec::EspColor { channels, heartbeat_ms, .. } => Self::Color(ColorEncoder::new(*channels, *heartbeat_ms)),
        }
    }
}

/// One connector's sink: its spec, encoder and port writer thread.
struct SerialEspSink {
    spec: SerialEspSinkSpec,
    encoder: Encoder,
    port: PortWriterThread,
}

// ── All serial sinks ─────────────────────────────────

/// The `serial-esp` sinks of the engine, by connector.
pub struct SerialEspOutputs {
    resolver: Arc<dyn SerialResolver>,
    emit: Emit,
    sinks: HashMap<String, SerialEspSink>,
    /// Monotonic origin of the color heartbeat clock.
    origin: Instant,
}

impl SerialEspOutputs {
    /// No sinks yet.
    pub fn new(resolver: Arc<dyn SerialResolver>, emit: Emit) -> Self {
        Self { resolver, emit, sinks: HashMap::new(), origin: Instant::now() }
    }

    /// Replaces the specs. Returns the accepted connectors and fatal problems
    /// (unresolvable tokens). Sinks absent from `specs` stop right away.
    pub fn set_specs(&mut self, specs: &[(String, SerialEspSinkSpec)]) -> (Vec<String>, Vec<(String, String)>) {
        let mut old = std::mem::take(&mut self.sinks);
        let mut accepted = Vec::new();
        let mut problems = Vec::new();
        for (id, spec) in specs {
            let kept = old.remove(id).filter(|s| s.spec.port_token() == spec.port_token() && !s.port.has_failed());
            let sink = match kept {
                Some(mut s) => {
                    if s.spec != *spec {
                        s.encoder = Encoder::from_spec(spec);
                        s.spec = spec.clone();
                        self.report_unaddressable(id, spec);
                    }
                    s
                }
                None => match self.start(id, spec) {
                    Ok(s) => {
                        self.report_unaddressable(id, spec);
                        s
                    }
                    Err(e) => {
                        problems.push((id.clone(), e));
                        continue;
                    }
                },
            };
            accepted.push(id.clone());
            self.sinks.insert(id.clone(), sink);
        }
        // `old` now holds removed sinks: dropping them stops their threads.
        drop(old);
        (accepted, problems)
    }

    /// Reports universes an `esp-dmx` spec maps above 255 once per new or
    /// changed spec (non-fatal): they are skipped, never wrapped (`esp_protocol.rs`).
    fn report_unaddressable(&self, id: &str, spec: &SerialEspSinkSpec) {
        let SerialEspSinkSpec::EspDmx { universes, .. } = spec else { return };
        let bad = unaddressable_universes(universes);
        if bad.is_empty() {
            return;
        }
        let list = bad.iter().map(u32::to_string).collect::<Vec<_>>().join(", ");
        let message = format!("universe {list} not sent: the ESP serial protocol carries universes 1–{MAX_ESP_UNIVERSE}");
        (self.emit)(EngineEvent::SinkError { connector_id: id.to_string(), message, fatal: false, at: system_now_ms() });
    }

    /// Resolves the token and starts the writer thread.
    fn start(&self, id: &str, spec: &SerialEspSinkSpec) -> Result<SerialEspSink, String> {
        let writer = self.resolver.resolve(spec.port_token())?;
        let port = PortWriterThread::start(writer, id, Arc::clone(&self.emit))?;
        Ok(SerialEspSink { spec: spec.clone(), encoder: Encoder::from_spec(spec), port })
    }

    /// True while at least one sink can still write.
    pub fn is_active(&self) -> bool {
        self.sinks.values().any(|s| !s.port.has_failed())
    }

    /// Encodes one frame for every sink and hands it to its writer (never blocks).
    pub fn submit(&mut self, dmx: &[u8]) {
        let now_ms = self.origin.elapsed().as_secs_f64() * 1000.0;
        for sink in self.sinks.values_mut() {
            if sink.port.has_failed() {
                continue;
            }
            match &mut sink.encoder {
                Encoder::Dmx { universes } => {
                    let frames = encode_dmx_frames(universes, dmx);
                    if !frames.is_empty() {
                        sink.port.put(Job::Dmx { universes: universes.clone(), frames });
                    }
                }
                Encoder::Color(enc) => {
                    if let Some(bytes) = enc.encode(dmx, now_ms) {
                        sink.port.put(Job::Raw(bytes));
                    }
                }
            }
        }
    }

    /// Stats of every running sink over `dt`.
    pub fn take_stats(&mut self, dt: Duration) -> Vec<(String, SinkStats)> {
        self.sinks.iter_mut().filter(|(_, s)| !s.port.has_failed()).map(|(id, s)| (id.clone(), s.port.take_stats(dt))).collect()
    }
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn specs_parse_both_encodings() {
        let dmx: SerialEspSinkSpec = serde_json::from_value(json!({"kind": "serial-esp", "encoding": "esp-dmx", "portToken": "native-serial:3", "universes": [2, 5]})).unwrap();
        assert_eq!(dmx, SerialEspSinkSpec::EspDmx { port_token: "native-serial:3".into(), universes: vec![2, 5] });
        let color: SerialEspSinkSpec = serde_json::from_value(json!({"kind": "serial-esp", "encoding": "esp-color", "portToken": "t",
            "channels": {"r": 20, "g": 21, "b": 22, "dimmer": -1}, "heartbeatMs": 1000})).unwrap();
        assert_eq!(color.port_token(), "t");
        assert!(serde_json::from_value::<SerialEspSinkSpec>(json!({"encoding": "esp-pixels", "portToken": "t"})).is_err());
        assert!(serde_json::from_value::<SerialEspSinkSpec>(json!({"encoding": "esp-dmx", "universes": [1]})).is_err());
    }

    #[test]
    fn unresolvable_tokens_are_reported_per_connector() {
        let ports = Arc::new(SerialPorts::default());
        let mut out = SerialEspOutputs::new(ports, Arc::new(|_| {}));
        let spec = |t: &str| SerialEspSinkSpec::EspDmx { port_token: t.into(), universes: vec![1] };
        let (accepted, problems) = out.set_specs(&[("a".into(), spec("native-serial:99")), ("b".into(), spec("esp-1#1"))]);
        assert!(accepted.is_empty());
        assert_eq!(problems.iter().map(|p| p.0.as_str()).collect::<Vec<_>>(), vec!["a", "b"]);
        assert!(!out.is_active());
    }
}
