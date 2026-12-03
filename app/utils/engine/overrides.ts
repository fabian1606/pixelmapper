// ── Fader overrides (packet 0x19) ─────────────────────────────────────────────
//
// Simple Desk / universe inspector faders set raw DMX values that replace the
// rendered output byte. Since ADR 0005 D1 the engine writes them onto its
// final frame (rs-engine/core/src/output_layers.rs); the host only encodes
// the current override map and dispatches it when it changes.

/** Bytes per entry: `u32 dmxIndex; u8 value`. */
const ENTRY_BYTES = 5;

/**
 * Encodes the 0x19 payload: `u32 count; { u32 dmxIndex; u8 value }`.
 * Keys are 0-based absolute buffer indexes; values are rounded and clamped
 * to 0–255. An empty map encodes "no overrides".
 */
export function encodeOverrides(overrides: ReadonlyMap<number, number>): Uint8Array {
  const bytes = new Uint8Array(4 + overrides.size * ENTRY_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, overrides.size, true);
  let pos = 4;
  for (const [index, value] of overrides) {
    view.setUint32(pos, index, true);
    view.setUint8(pos + 4, Math.max(0, Math.min(255, Math.round(value))));
    pos += ENTRY_BYTES;
  }
  return bytes;
}
