//! Commands to the engine thread and the decoding of their IPC form.
//!
//! The Tauri commands (`ipc.rs`) only decode their arguments into an
//! [`EngineCommand`] and queue it; the engine thread applies all queued
//! commands before the next frame. Decoding lives here as plain functions
//! over header values and bodies so it is tested without a webview.
//!
//! Binary data travels as raw IPC bodies (no JSON arrays of bytes), the
//! small parameters in headers, like `midi_send`:
//!
//! | command                     | body                          | headers                                  |
//! |-----------------------------|-------------------------------|------------------------------------------|
//! | `engine_dispatch`           | packet payload (header stripped) | `x-packet-type`: `23` or `0x17`       |
//! | `engine_sync_modifiers`     | 0x16 payload                  | `x-plugins`: JSON array of plugin hashes (table order) |
//! | `engine_sync_effects`       | 0x17 payload                  | –                                        |
//! | `engine_load_plugin`        | wasm bytes                    | `x-plugin-hash`: `sha256:<hex>`          |
//! | `engine_request_signatures` | u32 LE (group, signature) pairs | `x-generation`: u32                    |

use std::sync::Arc;

use super::sinks::SinkAssignment;
use super::ui::UiChannel;

/// Effects packet type (`TYPE_EFFECTS_BIN`).
pub const EFFECTS_PACKET_TYPE: u8 = 0x17;
/// Modifiers packet type (`TYPE_MODIFIERS_BIN`).
pub const MODIFIERS_PACKET_TYPE: u8 = 0x16;

/// The full packet type a delta packet changes part of (ABI 12): channels
/// delta 0x1B → 0x15, layout delta 0x1C → 0x14; `None` for full packets.
/// Deltas are never coalesced and are logged for replay (`core.rs`).
pub fn delta_base(packet_type: u8) -> Option<u8> {
    match packet_type {
        0x1B => Some(0x15),
        0x1C => Some(0x14),
        _ => None,
    }
}

/// One message to the engine thread (the worker's `onmessage` cases plus host commands).
pub enum EngineCommand {
    /// Binary packet payload (`dispatch`).
    Dispatch { packet_type: u8, data: Vec<u8> },
    /// Modifiers packet with its plugin table (`modifiers-sync`).
    SyncModifiers { packet: Vec<u8>, plugins: Vec<String> },
    /// Compiles and caches a plugin module (`plugin-load`).
    LoadPlugin { hash: String, wasm: Vec<u8> },
    /// Drops a plugin module (`plugin-unload`).
    UnloadPlugin { hash: String },
    /// Suspends plugin hashes; an empty list resumes all (`plugins-suspend`).
    SuspendPlugins { hashes: Vec<String> },
    /// Base tempo (`bpm`).
    SetBpm(f64),
    /// Speed multiplier, switches on the next common beat (`speed`).
    SetSpeed(f64),
    /// Clock epoch, wall-clock ms; restarts the beat clock (`epoch`).
    SetEpoch(f64),
    /// Tap at wall-clock ms: nudges the beat grid (`beat-align`).
    AlignBeat(f64),
    /// Live-value signature requests (`signatures-request`).
    RequestSignatures { requests: Vec<u32>, generation: u32 },
    /// Fresh engine, packet cache cleared (`reset`).
    Reset,
    /// Replaces the output sinks.
    SetSinks(Vec<SinkAssignment>),
    /// Sends previews and events to this channel (replaces the previous one).
    Subscribe(Arc<dyn UiChannel>),
    /// Stops previews (the page went away); events are buffered.
    Unsubscribe,
    /// The UI consumed previews up to `seq` (preview flow control).
    PreviewAck(u32),
    /// Ends the engine thread.
    Shutdown,
}

/// Commands that fully replace earlier state of the same kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoalesceKey {
    /// A full packet of this type (a full snapshot of its state; deltas
    /// have no key).
    Packet(u8),
    /// The modifiers packet with its table.
    Modifiers,
    /// Base tempo.
    Bpm,
    /// Signature requests.
    Signatures,
    /// The sink set.
    Sinks,
    /// Preview acks (cumulative).
    Ack,
}

impl EngineCommand {
    /// Key under which a directly following command of the same key makes
    /// this one redundant (the engine thread then skips it); `None` = always applied.
    pub fn coalesce_key(&self) -> Option<CoalesceKey> {
        match self {
            // A delta changes only part of the state: never skipped.
            Self::Dispatch { packet_type, .. } if delta_base(*packet_type).is_some() => None,
            Self::Dispatch { packet_type, .. } => Some(CoalesceKey::Packet(*packet_type)),
            Self::SyncModifiers { .. } => Some(CoalesceKey::Modifiers),
            Self::SetBpm(_) => Some(CoalesceKey::Bpm),
            Self::RequestSignatures { .. } => Some(CoalesceKey::Signatures),
            Self::SetSinks(_) => Some(CoalesceKey::Sinks),
            Self::PreviewAck(_) => Some(CoalesceKey::Ack),
            _ => None,
        }
    }

    /// True when `next`, queued directly after `self`, replaces it.
    pub fn superseded_by(&self, next: &EngineCommand) -> bool {
        self.coalesce_key().is_some_and(|k| next.coalesce_key() == Some(k))
    }
}

impl std::fmt::Debug for EngineCommand {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Dispatch { packet_type, data } => write!(f, "Dispatch(0x{packet_type:02x}, {} B)", data.len()),
            Self::SyncModifiers { packet, plugins } => write!(f, "SyncModifiers({} B, {plugins:?})", packet.len()),
            Self::LoadPlugin { hash, wasm } => write!(f, "LoadPlugin({hash}, {} B)", wasm.len()),
            Self::UnloadPlugin { hash } => write!(f, "UnloadPlugin({hash})"),
            Self::SuspendPlugins { hashes } => write!(f, "SuspendPlugins({hashes:?})"),
            Self::SetBpm(v) => write!(f, "SetBpm({v})"),
            Self::SetSpeed(v) => write!(f, "SetSpeed({v})"),
            Self::SetEpoch(v) => write!(f, "SetEpoch({v})"),
            Self::AlignBeat(v) => write!(f, "AlignBeat({v})"),
            Self::RequestSignatures { requests, generation } => write!(f, "RequestSignatures({} values, gen {generation})", requests.len()),
            Self::Reset => write!(f, "Reset"),
            Self::SetSinks(s) => write!(f, "SetSinks({} sinks)", s.len()),
            Self::Subscribe(_) => write!(f, "Subscribe"),
            Self::Unsubscribe => write!(f, "Unsubscribe"),
            Self::PreviewAck(seq) => write!(f, "PreviewAck({seq})"),
            Self::Shutdown => write!(f, "Shutdown"),
        }
    }
}

// ── Decoding ─────────────────────────────────────────

/// Parses a packet type header: decimal (`23`) or hex (`0x17`).
pub fn parse_packet_type(header: Option<&str>) -> Result<u8, String> {
    let raw = header.ok_or("missing header x-packet-type")?.trim();
    let parsed = match raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
        Some(hex) => u8::from_str_radix(hex, 16),
        None => raw.parse::<u8>(),
    };
    parsed.map_err(|_| format!("invalid x-packet-type {raw:?}"))
}

/// Parses the `x-plugins` header: a JSON array of plugin hashes.
pub fn parse_plugin_table(header: Option<&str>) -> Result<Vec<String>, String> {
    match header {
        // No header = a packet without plugin instances.
        None => Ok(Vec::new()),
        Some(raw) => serde_json::from_str::<Vec<String>>(raw).map_err(|e| format!("invalid x-plugins (JSON array of hashes expected): {e}")),
    }
}

/// Parses a required, non-empty string header.
pub fn parse_required(header: Option<&str>, name: &str) -> Result<String, String> {
    match header.map(str::trim) {
        Some(v) if !v.is_empty() => Ok(v.to_string()),
        _ => Err(format!("missing header {name}")),
    }
}

/// Parses a u32 header (decimal).
pub fn parse_u32(header: Option<&str>, name: &str) -> Result<u32, String> {
    let raw = header.ok_or_else(|| format!("missing header {name}"))?.trim();
    raw.parse::<u32>().map_err(|_| format!("invalid {name} {raw:?}"))
}

/// Decodes a body of little-endian u32 values (`Uint32Array` bytes).
pub fn parse_u32_le(body: &[u8]) -> Result<Vec<u32>, String> {
    if body.len() % 4 != 0 {
        return Err(format!("body of {} bytes is not a list of u32", body.len()));
    }
    Ok(body.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect())
}

/// Signature request command from its IPC form (pairs of group index and signature id).
pub fn signatures_command(body: &[u8], generation: Option<&str>) -> Result<EngineCommand, String> {
    let requests = parse_u32_le(body)?;
    if requests.len() % 2 != 0 {
        return Err("signature requests must be (group, signature) pairs".into());
    }
    Ok(EngineCommand::RequestSignatures { requests, generation: parse_u32(generation, "x-generation")? })
}

/// Validates a finite number argument.
pub fn finite(value: f64, name: &str) -> Result<f64, String> {
    if value.is_finite() { Ok(value) } else { Err(format!("{name} must be a finite number")) }
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packet_type_accepts_decimal_and_hex() {
        assert_eq!(parse_packet_type(Some("23")), Ok(0x17));
        assert_eq!(parse_packet_type(Some("0x1A")), Ok(0x1a));
        assert_eq!(parse_packet_type(Some(" 0x19 ")), Ok(0x19));
        assert!(parse_packet_type(Some("256")).is_err());
        assert!(parse_packet_type(Some("0xzz")).is_err());
        assert!(parse_packet_type(None).is_err());
    }

    #[test]
    fn plugin_table_is_a_json_array() {
        assert_eq!(parse_plugin_table(Some(r#"["sha256:a","sha256:b"]"#)), Ok(vec!["sha256:a".to_string(), "sha256:b".to_string()]));
        assert_eq!(parse_plugin_table(None), Ok(vec![]));
        assert!(parse_plugin_table(Some("sha256:a")).is_err());
    }

    #[test]
    fn signature_requests_decode_u32_pairs() {
        let body: Vec<u8> = [3u32, 1, 4, 2].iter().flat_map(|v| v.to_le_bytes()).collect();
        match signatures_command(&body, Some("7")).unwrap() {
            EngineCommand::RequestSignatures { requests, generation } => {
                assert_eq!(requests, vec![3, 1, 4, 2]);
                assert_eq!(generation, 7);
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(signatures_command(&body[..12], Some("1")).is_err(), "odd number of values");
        assert!(signatures_command(&body[..5], Some("1")).is_err(), "not u32 aligned");
        assert!(signatures_command(&body, None).is_err(), "generation required");
    }

    #[test]
    fn only_directly_repeated_state_commands_coalesce() {
        let d = |t: u8| EngineCommand::Dispatch { packet_type: t, data: vec![] };
        assert!(d(0x14).superseded_by(&d(0x14)));
        assert!(!d(0x14).superseded_by(&d(0x15)));
        assert!(!d(0x1B).superseded_by(&d(0x1B)), "channel deltas are never skipped");
        assert!(!d(0x1C).superseded_by(&d(0x1C)), "layout deltas are never skipped");
        assert!(d(0x1D).superseded_by(&d(0x1D)), "intensity factors are full replacements");
        assert!(EngineCommand::SetBpm(1.0).superseded_by(&EngineCommand::SetBpm(2.0)));
        assert!(!EngineCommand::AlignBeat(1.0).superseded_by(&EngineCommand::AlignBeat(2.0)), "taps are events, not state");
        assert!(!EngineCommand::LoadPlugin { hash: "a".into(), wasm: vec![] }.superseded_by(&EngineCommand::LoadPlugin { hash: "b".into(), wasm: vec![] }));
        assert!(!EngineCommand::Reset.superseded_by(&EngineCommand::Reset));
    }

    #[test]
    fn required_headers_and_numbers() {
        assert_eq!(parse_required(Some("sha256:x"), "x-plugin-hash"), Ok("sha256:x".into()));
        assert!(parse_required(Some("  "), "x-plugin-hash").is_err());
        assert!(finite(f64::NAN, "bpm").is_err());
        assert_eq!(finite(120.0, "bpm"), Ok(120.0));
    }
}
