//! Events of the native engine host (ADR 0005 D4 `EngineEvent`).
//!
//! Serialized as JSON with a `type` tag, field for field like the web host's
//! `EngineEvent` union (`app/utils/engine/engine-host.ts`), so the TypeScript
//! glue forwards them unchanged:
//!
//! | `type`             | fields                                              |
//! |--------------------|-----------------------------------------------------|
//! | `plugin-error`     | `instance` (−1 = load failure), `hash`, `message`, `reason` (`budget` / `abort` / `trap`) |
//! | `plugin-log`       | `hash`, `message`                                   |
//! | `engine.failed`    | `failure: { kind, message, fatal }`                 |
//! | `engine.respawned` | `suspended: string[]` (always empty natively)       |
//! | `sink.error`       | `connectorId`, `message`, `fatal`, `at`             |
//! | `sink.stats`       | `connectorId`, `fps`, `drops`, `lastSendAt`         |

use rs_engine_core::runtime_wasmtime::RuntimeEvent;
use serde::Serialize;

// ── Failures ─────────────────────────────────────────

/// What failed (`EngineFailure.kind` in `engine-abi.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FailureKind {
    /// A render panicked.
    Render,
    /// A packet was rejected or its handling panicked.
    Dispatch,
}

/// One engine failure (`EngineFailure` in `engine-abi.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EngineFailure {
    /// Failure class.
    pub kind: FailureKind,
    /// Human-readable message.
    pub message: String,
    /// Fatal failures stop rendering until the engine is reset.
    pub fatal: bool,
}

// ── Events ───────────────────────────────────────────

/// Everything the host reports besides previews.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type")]
pub enum EngineEvent {
    /// A modifier plugin failed (budget, abort, trap) or did not compile.
    #[serde(rename = "plugin-error")]
    PluginError {
        /// Modifier instance key; −1 for compile failures (as the worker).
        instance: i64,
        /// Plugin content hash.
        hash: String,
        /// Error message.
        message: String,
        /// `budget`, `abort` or `trap`.
        reason: String,
    },
    /// A `pm.log` message of a plugin (rate-limited by the runtime).
    #[serde(rename = "plugin-log")]
    PluginLog {
        /// Plugin content hash.
        hash: String,
        /// Log text.
        message: String,
    },
    /// A render or dispatch failed (`EngineFailure`).
    #[serde(rename = "engine.failed")]
    EngineFailed {
        /// The failure.
        failure: EngineFailure,
    },
    /// The engine was rebuilt from its replay cache after a panic.
    #[serde(rename = "engine.respawned")]
    EngineRespawned {
        /// Suspended plugin hashes (the native host suspends none).
        suspended: Vec<String>,
    },
    /// A sink could not send (`fatal` = it stopped and needs a new spec).
    #[serde(rename = "sink.error", rename_all = "camelCase")]
    SinkError {
        /// Connector that owns the sink.
        connector_id: String,
        /// Error message.
        message: String,
        /// True when the sink stopped.
        fatal: bool,
        /// Wall clock (`Date.now()` equivalent) of the error.
        at: f64,
    },
    /// Sink statistics, about once per second while a sink runs.
    #[serde(rename = "sink.stats", rename_all = "camelCase")]
    SinkStats {
        /// Connector that owns the sink.
        connector_id: String,
        /// Frames handed to the transport per second over the last interval.
        fps: f64,
        /// Frames dropped (transport still busy with an older one) since the previous stats event.
        drops: u64,
        /// Wall clock of the last successful send; 0 = nothing sent yet.
        last_send_at: f64,
    },
}

impl EngineEvent {
    /// A failure event.
    pub fn failed(kind: FailureKind, message: impl Into<String>, fatal: bool) -> Self {
        Self::EngineFailed { failure: EngineFailure { kind, message: message.into(), fatal } }
    }

    /// The JSON text sent over the channel.
    pub fn to_json(&self) -> String {
        // Plain data without maps keyed by non-strings: serialization cannot fail.
        serde_json::to_string(self).unwrap_or_else(|e| format!(r#"{{"type":"engine.failed","failure":{{"kind":"render","message":"event encoding failed: {e}","fatal":false}}}}"#))
    }
}

impl From<RuntimeEvent> for EngineEvent {
    /// Maps a wasmtime runtime event onto the worker's `plugin-error` / `plugin-log` messages.
    fn from(e: RuntimeEvent) -> Self {
        match e {
            RuntimeEvent::PluginError { instance, hash, message, reason } => Self::PluginError {
                instance: instance.map_or(-1, i64::from),
                hash,
                message,
                reason: reason.as_str().to_string(),
            },
            RuntimeEvent::PluginLog { hash, message } => Self::PluginLog { hash, message },
        }
    }
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use rs_engine_core::runtime_wasmtime::TrapReason;
    use serde_json::{json, Value};

    /// Serializes to a JSON value.
    fn v(e: &EngineEvent) -> Value {
        serde_json::from_str(&e.to_json()).unwrap()
    }

    #[test]
    fn events_serialize_like_the_web_host() {
        let e = EngineEvent::from(RuntimeEvent::PluginError { instance: None, hash: "h".into(), message: "m".into(), reason: TrapReason::Budget });
        assert_eq!(v(&e), json!({"type": "plugin-error", "instance": -1, "hash": "h", "message": "m", "reason": "budget"}));
        let e = EngineEvent::from(RuntimeEvent::PluginLog { hash: "h".into(), message: "hi".into() });
        assert_eq!(v(&e), json!({"type": "plugin-log", "hash": "h", "message": "hi"}));
        let e = EngineEvent::failed(FailureKind::Dispatch, "bad", false);
        assert_eq!(v(&e), json!({"type": "engine.failed", "failure": {"kind": "dispatch", "message": "bad", "fatal": false}}));
        let e = EngineEvent::EngineRespawned { suspended: vec![] };
        assert_eq!(v(&e), json!({"type": "engine.respawned", "suspended": []}));
        let e = EngineEvent::SinkError { connector_id: "c".into(), message: "x".into(), fatal: true, at: 5.0 };
        assert_eq!(v(&e), json!({"type": "sink.error", "connectorId": "c", "message": "x", "fatal": true, "at": 5.0}));
        let e = EngineEvent::SinkStats { connector_id: "c".into(), fps: 44.0, drops: 2, last_send_at: 7.0 };
        assert_eq!(v(&e), json!({"type": "sink.stats", "connectorId": "c", "fps": 44.0, "drops": 2, "lastSendAt": 7.0}));
    }
}
