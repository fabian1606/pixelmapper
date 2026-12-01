//! ESP32 serial protocol for the native `serial-esp` sink (ADR 0005 D6, P6).
//!
//! A byte-exact port of `extensions/connector-esp/protocol.ts` (the packets
//! a serial node or the ESP-NOW bridge receive) plus the per-frame logic of
//! the connectors' legacy path:
//!
//! - `esp-dmx` (`EspSerialConnector.sendFrame`): one `TYPE_DMX_FRAME` per
//!   spec universe in order (universes past the rendered frame skipped, as
//!   `connections-store.sendFrame`), preceded by `TYPE_UNIVERSE_MAP` of all
//!   spec universes whenever that list differs from the one last sent on this
//!   port, and only in a frame that sends at least one universe.
//! - `esp-color` (`EspNowBridgeConnector.onEngineState`): the fixture's
//!   R, G, B and dimmer (missing channel: 0, missing dimmer: 255) as
//!   `TYPE_COLOR_CMD` when the color changed or `heartbeatMs` passed since
//!   the last send.
//!
//! Golden vectors (`esp_vectors.json`) are generated from the TypeScript
//! side by `extensions/connector-esp/sink-vectors.test.ts`.
//!
//! **Limits** (the firmware format must not change): the universe of a
//! DMX frame and the count and entries of a universe map are one byte each.
//! Universes outside 1–255 are never sent (no frame, not in the map: they
//! would wrap onto another universe) and the map holds at most 255 entries;
//! `serial_esp.rs` reports such universes once as a non-fatal `sink.error`.
//! Same rule as `isEspUniverse` / `espUniverseMap` in `protocol.ts`.

/// Slots of one universe.
pub const UNIVERSE_SIZE: usize = 512;
/// `TYPE_UNIVERSE_MAP`: `[count, u1, u2, …]`.
pub const TYPE_UNIVERSE_MAP: u8 = 0x18;
/// `TYPE_COLOR_CMD`: `[r, g, b, brightness]`.
pub const TYPE_COLOR_CMD: u8 = 0x20;
/// `TYPE_DMX_FRAME`: `[universe, 512 slots]`.
pub const TYPE_DMX_FRAME: u8 = 0x21;
/// Highest universe a serial node can address (`MAX_ESP_UNIVERSE`).
pub const MAX_ESP_UNIVERSE: u32 = 255;
/// Most entries of a universe map (count byte).
pub const MAX_UNIVERSE_MAP_ENTRIES: usize = 255;

/// True for a universe a serial node can receive (1–255, `isEspUniverse`).
pub fn is_esp_universe(universe: u32) -> bool {
    (1..=MAX_ESP_UNIVERSE).contains(&universe)
}

/// The universe-map entries of the mapped `universes` (`espUniverseMap`):
/// only addressable universes, in order, at most 255.
pub fn esp_universe_map(universes: &[u32]) -> Vec<u8> {
    universes.iter().filter(|u| is_esp_universe(**u)).take(MAX_UNIVERSE_MAP_ENTRIES).map(|u| *u as u8).collect()
}

/// Universes of `universes` that cannot be sent (outside 1–255; 0 = unmapped is not listed).
pub fn unaddressable_universes(universes: &[u32]) -> Vec<u32> {
    universes.iter().copied().filter(|u| *u != 0 && !is_esp_universe(*u)).collect()
}

// ── Packets (protocol.ts) ────────────────────────────

/// Appends `[0xAA, 0x55, type, len_lo, len_hi, payload…]` to `out`.
pub fn push_frame(out: &mut Vec<u8>, packet_type: u8, payload: &[u8]) {
    let len = payload.len();
    out.extend_from_slice(&[0xaa, 0x55, packet_type, (len & 0xff) as u8, ((len >> 8) & 0xff) as u8]);
    out.extend_from_slice(payload);
}

/// `universeMap(universes)`: count and universes (at most 255 entries, see `esp_universe_map`).
pub fn push_universe_map(out: &mut Vec<u8>, universes: &[u8]) {
    assert!(universes.len() <= MAX_UNIVERSE_MAP_ENTRIES, "universe map of {} entries", universes.len());
    let mut payload = Vec::with_capacity(1 + universes.len());
    payload.push(universes.len() as u8);
    payload.extend_from_slice(universes);
    push_frame(out, TYPE_UNIVERSE_MAP, &payload);
}

/// `dmxFrame(universe, data)`: the first 512 bytes of `data`, zero-padded.
pub fn push_dmx_frame(out: &mut Vec<u8>, universe: u8, data: &[u8]) {
    let mut payload = [0u8; 1 + UNIVERSE_SIZE];
    payload[0] = universe;
    let n = data.len().min(UNIVERSE_SIZE);
    payload[1..1 + n].copy_from_slice(&data[..n]);
    push_frame(out, TYPE_DMX_FRAME, &payload);
}

/// `colorCommand(r, g, b, brightness)`.
pub fn push_color_command(out: &mut Vec<u8>, rgbd: [u8; 4]) {
    push_frame(out, TYPE_COLOR_CMD, &rgbd);
}

// ── esp-dmx ──────────────────────────────────────────

/// DMX frames of one engine frame for `universes` (empty = nothing to send).
/// Universes above 255 are skipped (they do not fit the universe byte).
pub fn encode_dmx_frames(universes: &[u32], dmx: &[u8]) -> Vec<u8> {
    let total = (dmx.len() / UNIVERSE_SIZE).max(1) as u32;
    let zeros = [0u8; UNIVERSE_SIZE];
    let mut out = Vec::new();
    for &u in universes.iter().filter(|u| is_esp_universe(**u) && **u <= total) {
        let start = (u as usize - 1) * UNIVERSE_SIZE;
        // An incomplete last universe is sent as zeros (`universeSlice`).
        push_dmx_frame(&mut out, u as u8, dmx.get(start..start + UNIVERSE_SIZE).unwrap_or(&zeros));
    }
    out
}

/// The universe map last sent on one port (lives with the port's writer, so a
/// dropped frame never loses a pending map).
#[derive(Debug, Default)]
pub struct UniverseMapState {
    sent: Option<Vec<u32>>,
}

impl UniverseMapState {
    /// The map packet to write before `frames`, if `universes` differs from the last sent one.
    pub fn prefix(&self, universes: &[u32]) -> Option<Vec<u8>> {
        (self.sent.as_deref() != Some(universes)).then(|| {
            let map = esp_universe_map(universes);
            let mut out = Vec::with_capacity(6 + map.len());
            push_universe_map(&mut out, &map);
            out
        })
    }

    /// Records a successful write of `universes`' map.
    pub fn mark_sent(&mut self, universes: &[u32]) {
        self.sent = Some(universes.to_vec());
    }
}

// ── esp-color ────────────────────────────────────────

/// Absolute DMX indices of the color fixture (`EspColorChannels`, −1 = missing).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
pub struct ColorChannels {
    pub r: i64,
    pub g: i64,
    pub b: i64,
    pub dimmer: i64,
}

/// Dedup + heartbeat of the ESP-NOW bridge (`EspNowBridgeConnector.onEngineState`).
#[derive(Debug, Clone)]
pub struct ColorEncoder {
    channels: ColorChannels,
    heartbeat_ms: f64,
    last: Option<[u8; 4]>,
    last_ms: f64,
}

impl ColorEncoder {
    /// A fresh encoder (the first frame always sends).
    pub fn new(channels: ColorChannels, heartbeat_ms: f64) -> Self {
        Self { channels, heartbeat_ms, last: None, last_ms: 0.0 }
    }

    /// The color command for this frame at `now_ms` (monotonic ms), or `None` when deduplicated.
    pub fn encode(&mut self, dmx: &[u8], now_ms: f64) -> Option<Vec<u8>> {
        let at = |i: i64, fallback: u8| usize::try_from(i).ok().and_then(|i| dmx.get(i).copied()).unwrap_or(fallback);
        let c = self.channels;
        let rgbd = [at(c.r, 0), at(c.g, 0), at(c.b, 0), at(c.dimmer, 255)];
        if self.last == Some(rgbd) && now_ms - self.last_ms < self.heartbeat_ms {
            return None;
        }
        self.last = Some(rgbd);
        self.last_ms = now_ms;
        let mut out = Vec::with_capacity(9);
        push_color_command(&mut out, rgbd);
        Some(out)
    }
}

// ── Tests ────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    /// Shared with `extensions/connector-esp/sink-vectors.test.ts`.
    const VECTORS: &str = include_str!("esp_vectors.json");

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Vectors {
        packets: Packets,
        esp_dmx: Vec<DmxStep>,
        esp_color: Vec<ColorStream>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Packets {
        dmx_frame: Vec<DmxFrameCase>,
        universe_map: Vec<MapCase>,
        color_command: Vec<ColorCase>,
    }
    #[derive(Deserialize)]
    struct DmxFrameCase {
        universe: u8,
        data: String,
        expected: String,
    }
    #[derive(Deserialize)]
    struct MapCase {
        universes: Vec<u8>,
        expected: String,
    }
    #[derive(Deserialize)]
    struct ColorCase {
        rgbd: [u8; 4],
        expected: String,
    }
    #[derive(Deserialize)]
    struct DmxStep {
        universes: Vec<u32>,
        dmx: String,
        expected: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ColorStream {
        channels: ColorChannels,
        heartbeat_ms: f64,
        steps: Vec<ColorStep>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ColorStep {
        elapsed_ms: f64,
        dmx: String,
        expected: String,
    }

    /// Decodes lowercase hex.
    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    fn vectors() -> Vectors {
        serde_json::from_str(VECTORS).expect("esp_vectors.json")
    }

    #[test]
    fn packets_match_protocol_ts() {
        let v = vectors().packets;
        for c in v.dmx_frame {
            let mut out = Vec::new();
            push_dmx_frame(&mut out, c.universe, &unhex(&c.data));
            assert_eq!(out, unhex(&c.expected), "dmxFrame({})", c.universe);
        }
        for c in v.universe_map {
            let mut out = Vec::new();
            push_universe_map(&mut out, &c.universes);
            assert_eq!(out, unhex(&c.expected), "universeMap({:?})", c.universes);
        }
        for c in v.color_command {
            let mut out = Vec::new();
            push_color_command(&mut out, c.rgbd);
            assert_eq!(out, unhex(&c.expected), "colorCommand({:?})", c.rgbd);
        }
    }

    #[test]
    fn dmx_stream_matches_the_serial_connector() {
        let mut map = UniverseMapState::default();
        for (i, step) in vectors().esp_dmx.iter().enumerate() {
            // Same composition as the port writer thread (`serial_port_writer.rs`).
            let frames = encode_dmx_frames(&step.universes, &unhex(&step.dmx));
            let mut out = Vec::new();
            if !frames.is_empty() {
                if let Some(prefix) = map.prefix(&step.universes) {
                    out.extend(prefix);
                    map.mark_sent(&step.universes);
                }
                out.extend(frames);
            }
            assert_eq!(out, unhex(&step.expected), "esp-dmx step {i} ({:?})", step.universes);
        }
    }

    #[test]
    fn universes_above_255_are_skipped_not_wrapped() {
        let dmx = vec![7u8; 300 * UNIVERSE_SIZE];
        // 256 would wrap onto 0 and 257 onto universe 1: neither is sent.
        let frames = encode_dmx_frames(&[256, 1, 257], &dmx);
        let mut one = Vec::new();
        push_dmx_frame(&mut one, 1, &dmx[..UNIVERSE_SIZE]);
        assert_eq!(frames, one);
        assert_eq!(esp_universe_map(&[256, 1, 0, 257, 255]), vec![1, 255]);
        assert_eq!(unaddressable_universes(&[256, 1, 0, 300]), vec![256, 300]);
        // At most 255 map entries (the count byte).
        assert_eq!(esp_universe_map(&[1; 300]).len(), MAX_UNIVERSE_MAP_ENTRIES);
        assert!(encode_dmx_frames(&[256], &dmx).is_empty(), "only unaddressable universes: nothing (not even the map) is written");
        // The map written before the frames holds only universe 1 (as the TS connector).
        let mut map = Vec::new();
        push_universe_map(&mut map, &[1]);
        assert_eq!(UniverseMapState::default().prefix(&[256, 1, 257]), Some(map));
    }

    #[test]
    fn color_stream_matches_the_espnow_bridge() {
        for stream in vectors().esp_color {
            let mut enc = ColorEncoder::new(stream.channels, stream.heartbeat_ms);
            for (i, step) in stream.steps.iter().enumerate() {
                let out = enc.encode(&unhex(&step.dmx), step.elapsed_ms).unwrap_or_default();
                assert_eq!(out, unhex(&step.expected), "esp-color step {i} at {} ms", step.elapsed_ms);
            }
        }
    }
}
