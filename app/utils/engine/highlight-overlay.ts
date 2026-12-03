import type { Fixture } from '~/utils/engine/core/fixture';
import { openValuesFor } from '~/utils/engine/core/photometry';

// ── Highlight overlay ─────────────────────────────────────────────────────────
//
// "Highlight" identifies fixtures on the rig: they blink full white until the
// highlight is stopped. The engine writes it onto its final output (after the
// render and the Simple Desk overrides; packet 0x1A, ADR 0005 D1,
// rs-engine/core/src/output_layers.rs), so running effects can't mask it —
// RGB-only fixtures (pixel bars, X-Tubes) have no dimmer that could carry a
// base-value highlight through an effect that drives their color. The blink
// phase is `floor(wallMs / HIGHLIGHT_HALF_PERIOD_MS) % 2 === 0` on the
// worker's wall clock (`Date.now()`, passed via `WasmEngine.set_wall_clock`).

/** Blink half period: 250 ms on, 250 ms off (2 Hz). */
export const HIGHLIGHT_HALF_PERIOD_MS = 250;

/** One buffer slot the highlight writes, with its value in the on and off phase. */
export interface HighlightSlot {
  /** 0-based index into the global output buffer. */
  index: number;
  on: number;
  off: number;
}

/**
 * Buffer slots that make `fixtures` emit white (on) or nothing (off).
 * Shutter and color wheel stay at their open/white value in the off phase so
 * the blink comes from intensity alone, not from wheel or shutter motion.
 */
export function buildHighlightSlots(fixtures: Fixture[]): HighlightSlot[] {
  const slots: HighlightSlot[] = [];
  for (const fixture of fixtures) {
    const base = fixture.startAddress - 1;
    for (const { channel, value } of openValuesFor(fixture)) {
      const keepsOpen = channel.role === 'SHUTTER' || channel.role === 'COLOR_WHEEL';
      slots.push({ index: base + channel.addressOffset, on: value, off: keepsOpen ? value : 0 });
    }
  }
  return slots;
}

/** Bytes per slot: `u32 dmxIndex; u8 on; u8 off`. */
const SLOT_BYTES = 6;

/**
 * Encodes the 0x1A payload: `f32 halfPeriodMs; u32 count; { u32 dmxIndex;
 * u8 on; u8 off }`. No slots = no highlight.
 */
export function encodeHighlight(slots: readonly HighlightSlot[], halfPeriodMs: number = HIGHLIGHT_HALF_PERIOD_MS): Uint8Array {
  const bytes = new Uint8Array(8 + slots.length * SLOT_BYTES);
  const view = new DataView(bytes.buffer);
  view.setFloat32(0, halfPeriodMs, true);
  view.setUint32(4, slots.length, true);
  slots.forEach((slot, i) => {
    const pos = 8 + i * SLOT_BYTES;
    view.setUint32(pos, slot.index, true);
    // setUint8 converts like the former `buffer[i] = value` (ToUint8).
    view.setUint8(pos + 4, slot.on);
    view.setUint8(pos + 5, slot.off);
  });
  return bytes;
}
