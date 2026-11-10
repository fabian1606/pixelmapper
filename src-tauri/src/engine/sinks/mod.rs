//! Output sinks of the native engine host (ADR 0005 D2, D6).
//!
//! `engine_set_sinks` hands over the connectors' `OutputSinkSpec`s as JSON,
//! exactly as the extension API defines them
//! (`packages/extension-api/src/output-sinks.ts`):
//!
//! ```json
//! [{ "connectorId": "c1",
//!    "spec": { "kind": "artnet", "bridge": { "transport": "in-process" }, "sync": true,
//!              "routes": [{ "universe": 1, "target": { "nodeId": "7FF0:8A1B2C3D", "portAddress": 1 } },
//!                         { "universe": 2, "target": { "ip": "10.0.0.7", "portAddress": 3 } }] } }]
//! ```
//!
//! Each spec is parsed on its own, so one bad spec only fails its connector
//! (`sink.error`, fatal). Supported natively: `artnet` over the in-process
//! bridge. `ws-frames` and `serial-esp` follow in P6 and are reported as
//! unsupported until then.
//!
//! The engine thread calls [`SinkSet::submit`] with every frame; sinks never
//! block it (they hand the frame to a latest-wins slot that their own task
//! drains, see `artnet.rs`).

pub mod artnet;
pub mod artnet_link;

use std::sync::Arc;
use std::time::Instant;

use serde::Deserialize;
use serde_json::Value;

use super::events::EngineEvent;
use artnet::{ArtNetOutput, ArtNetSinkSpec, BridgeEndpoint};
pub use artnet_link::ArtNetLink;

/// Callback that delivers events to the UI from any thread.
pub type Emit = Arc<dyn Fn(EngineEvent) + Send + Sync>;

/// Interval of `sink.stats` events.
pub const STATS_INTERVAL: std::time::Duration = std::time::Duration::from_secs(1);

/// A connector's sink as handed to `engine_set_sinks` (`SinkAssignment` in `engine-host.ts`).
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SinkAssignment {
    /// Connector that owns the sink (events are addressed to it).
    pub connector_id: String,
    /// The `OutputSinkSpec`, parsed per kind when applied.
    pub spec: Value,
}

/// A spec after parsing.
#[derive(Debug, Clone, PartialEq)]
pub enum ParsedSpec {
    /// Art-Net through the bridge.
    ArtNet(ArtNetSinkSpec),
    /// A kind the native host does not run (yet).
    Unsupported(String),
}

/// Parses an `OutputSinkSpec` by its `kind` tag.
pub fn parse_spec(spec: &Value) -> Result<ParsedSpec, String> {
    let kind = spec.get("kind").and_then(Value::as_str).ok_or("sink spec without a kind")?;
    match kind {
        "artnet" => serde_json::from_value::<ArtNetSinkSpec>(spec.clone())
            .map(ParsedSpec::ArtNet)
            .map_err(|e| format!("invalid artnet sink spec: {e}")),
        other => Ok(ParsedSpec::Unsupported(other.to_string())),
    }
}

/// Transports the sinks can use (injected: the app's bridge, a test bridge, or none).
#[derive(Clone)]
pub struct SinkEnv {
    /// The in-process Art-Net bridge, if available.
    pub artnet: Option<Arc<dyn ArtNetLink>>,
    /// Event delivery (sink errors from transport tasks).
    pub emit: Emit,
}

/// All running sinks of the engine.
pub struct SinkSet {
    env: SinkEnv,
    artnet: Option<ArtNetOutput>,
    /// Connectors with a running sink (stats are sent for these).
    active: Vec<String>,
    stats_at: Option<Instant>,
}

impl SinkSet {
    /// No sinks yet.
    pub fn new(env: SinkEnv) -> Self {
        Self { env, artnet: None, active: Vec::new(), stats_at: None }
    }

    /// True while at least one sink runs (App Nap opt-out, `activity.rs`).
    pub fn is_active(&self) -> bool {
        !self.active.is_empty()
    }


    /// Replaces the sink set. Sinks of the same transport are updated in
    /// place (the Art-Net session survives). Problems are returned as events.
    pub fn apply(&mut self, assignments: &[SinkAssignment], wall_ms: f64) -> Vec<EngineEvent> {
        let mut events = Vec::new();
        let error = |connector_id: &str, message: String| EngineEvent::SinkError { connector_id: connector_id.to_string(), message, fatal: true, at: wall_ms };
        let mut artnet_specs: Vec<(String, ArtNetSinkSpec)> = Vec::new();
        for a in assignments {
            match parse_spec(&a.spec) {
                Ok(ParsedSpec::ArtNet(spec)) => match &spec.bridge {
                    BridgeEndpoint::InProcess => artnet_specs.push((a.connector_id.clone(), spec)),
                    BridgeEndpoint::Websocket { url } => {
                        events.push(error(&a.connector_id, format!("the desktop engine sends Art-Net through the built-in bridge, not {url}")))
                    }
                },
                Ok(ParsedSpec::Unsupported(kind)) => {
                    events.push(error(&a.connector_id, format!("sink kind {kind:?} is not supported by the desktop engine yet (ADR 0005 P6)")))
                }
                Err(message) => events.push(error(&a.connector_id, message)),
            }
        }

        self.active.clear();
        if artnet_specs.is_empty() {
            // Dropping the output ends its bridge session (no orphaned refresh).
            self.artnet = None;
        } else if let Some(link) = &self.env.artnet {
            let out = self.artnet.get_or_insert_with(|| ArtNetOutput::start(link.as_ref(), Arc::clone(&self.env.emit)));
            let (accepted, problems) = out.set_specs(&artnet_specs);
            for (connector_id, message) in problems {
                events.push(EngineEvent::SinkError { connector_id, message, fatal: false, at: wall_ms });
            }
            self.active.extend(accepted);
        } else {
            for (id, _) in &artnet_specs {
                events.push(error(id, "the built-in Art-Net bridge is not available".into()));
            }
        }
        events
    }

    /// Hands one final frame to every sink (never blocks).
    pub fn submit(&mut self, dmx: &[u8]) {
        if let Some(out) = &mut self.artnet {
            out.submit(dmx);
        }
    }

    /// `sink.stats` for every active connector, once per [`STATS_INTERVAL`].
    pub fn poll_stats(&mut self, now: Instant, out: &mut Vec<EngineEvent>) {
        let Some(at) = self.stats_at else {
            self.stats_at = Some(now);
            return;
        };
        let dt = now.duration_since(at);
        if dt < STATS_INTERVAL {
            return;
        }
        self.stats_at = Some(now);
        if let Some(a) = &mut self.artnet {
            let s = a.take_stats(dt);
            for connector_id in a.connectors() {
                out.push(EngineEvent::SinkStats { connector_id: connector_id.clone(), fps: s.fps, drops: s.drops, last_send_at: s.last_send_at });
            }
        }
    }
}

/// Counters of one sink over a stats interval.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct SinkStats {
    /// Frames handed to the transport per second.
    pub fps: f64,
    /// Frames dropped since the previous interval.
    pub drops: u64,
    /// Wall clock of the last send (0 = none).
    pub last_send_at: f64,
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn specs_parse_by_kind() {
        let spec = json!({"kind": "artnet", "bridge": {"transport": "in-process"}, "sync": true,
            "routes": [{"universe": 1, "target": {"nodeId": "7FF0:1", "portAddress": 1}}]});
        match parse_spec(&spec).unwrap() {
            ParsedSpec::ArtNet(s) => {
                assert_eq!(s.bridge, BridgeEndpoint::InProcess);
                assert_eq!(s.routes.len(), 1);
                assert!(s.sync);
            }
            other => panic!("unexpected {other:?}"),
        }
        let ws = json!({"kind": "artnet", "bridge": {"transport": "websocket", "url": "ws://x"}, "routes": [], "sync": false});
        assert!(matches!(parse_spec(&ws).unwrap(), ParsedSpec::ArtNet(ArtNetSinkSpec { bridge: BridgeEndpoint::Websocket { .. }, .. })));
        assert_eq!(parse_spec(&json!({"kind": "ws-frames", "url": "x"})).unwrap(), ParsedSpec::Unsupported("ws-frames".into()));
        assert!(parse_spec(&json!({"kind": "artnet"})).is_err());
        assert!(parse_spec(&json!({"url": "x"})).is_err());
    }

    #[test]
    fn assignments_deserialize_from_the_ipc_json() {
        let a: Vec<SinkAssignment> = serde_json::from_value(json!([{"connectorId": "c1", "spec": {"kind": "serial-esp"}}])).unwrap();
        assert_eq!(a[0].connector_id, "c1");
    }

    #[test]
    fn unsupported_and_bad_specs_fail_only_their_connector() {
        let emit: Emit = Arc::new(|_| {});
        let mut set = SinkSet::new(SinkEnv { artnet: None, emit });
        let events = set.apply(
            &[
                SinkAssignment { connector_id: "a".into(), spec: json!({"kind": "serial-esp", "encoding": "esp-dmx"}) },
                SinkAssignment { connector_id: "b".into(), spec: json!({"kind": "artnet", "bridge": {"transport": "in-process"}, "routes": [], "sync": true}) },
            ],
            1.0,
        );
        assert_eq!(events.len(), 2);
        assert!(events.iter().all(|e| matches!(e, EngineEvent::SinkError { fatal: true, .. })));
        assert!(!set.is_active());
    }
}
