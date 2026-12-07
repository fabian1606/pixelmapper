/**
 * ESP32 firmware packets sent by the engine worker's sinks. Same encoding
 * as the connector's encoders (`extensions/connector-esp/protocol.ts`,
 * parity-tested): `[0xAA][0x55][type][len_lo][len_hi][payload…]`.
 */
import type { EspStripLayout } from '@pixelmapper/extension-api';

/** Strip slot layout. */
export const TYPE_STRIP_SLOTS = 0x1a;
/** Rendered pixel bytes of one strip slot. */
export const TYPE_PIXEL_FRAME = 0x22;

/** Chip ids in `TYPE_STRIP_SLOTS` (as `STRIP_CHIP_TYPE_ID` of the connector). */
const CHIP_TYPE_ID: Record<string, number> = {
  'WS2812B': 0,
  'WS2811': 1,
  'SK6812-RGB': 2,
  'SK6812-RGBW': 3,
  'APA102': 4,
};

/** Frames a payload. */
function frame(type: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = 0xaa;
  out[1] = 0x55;
  out[2] = type;
  out[3] = payload.length & 0xff;
  out[4] = (payload.length >> 8) & 0xff;
  out.set(payload, 5);
  return out;
}

/** Little-endian u16 (clamped, rounded) into `buf` at `o`. */
function u16(buf: Uint8Array, o: number, v: number): void {
  const x = Math.max(0, Math.min(65535, Math.round(v)));
  buf[o] = x & 0xff;
  buf[o + 1] = (x >> 8) & 0xff;
}

/** `[count]` then 8 bytes per slot: pin, chip, ledCount u16, groupSize u16, ledsPerMeter u16. */
export function stripSlots(slots: readonly EspStripLayout[]): Uint8Array {
  const n = Math.min(slots.length, 255);
  const p = new Uint8Array(1 + n * 8);
  p[0] = n;
  for (let i = 0; i < n; i++) {
    const s = slots[i]!;
    const o = 1 + i * 8;
    p[o] = s.pin & 0xff;
    p[o + 1] = CHIP_TYPE_ID[s.chipType] ?? 0;
    u16(p, o + 2, s.ledCount);
    u16(p, o + 4, Math.max(1, s.groupSize));
    u16(p, o + 6, s.ledsPerMeter);
  }
  return frame(TYPE_STRIP_SLOTS, p);
}

/** Most strip slots (slot index / count byte; `MAX_STRIP_SLOTS` of the connector). */
export const MAX_STRIP_SLOTS = 255;
/** Most pixel bytes of one pixel frame (u16 packet length minus slot + count). */
export const MAX_PIXEL_FRAME_BYTES = 0xffff - 3;

/**
 * Why a slot cannot be sent as a pixel frame (index or length do not fit
 * the firmware format), or null. Same rule and text as the connector's
 * `pixelFrameProblem`: such slots are skipped and reported once instead of
 * wrapping onto another slot.
 */
export function pixelFrameProblem(slot: number, byteLength: number): string | null {
  if (slot < 0 || slot >= MAX_STRIP_SLOTS) return `strip slot ${slot + 1} not sent: the node protocol carries at most ${MAX_STRIP_SLOTS} slots`;
  if (byteLength > MAX_PIXEL_FRAME_BYTES) return `strip slot ${slot + 1} not sent: ${byteLength} bytes exceed the ${MAX_PIXEL_FRAME_BYTES}-byte pixel frame`;
  return null;
}

/**
 * Rendered pixel bytes (RGB/RGBW per logical pixel) of one strip slot, in
 * one allocation (same bytes as `frame(TYPE_PIXEL_FRAME, [slot, count, …])`).
 * Throws a RangeError where `pixelFrameProblem` reports a problem.
 */
export function pixelFrame(slot: number, bytes: Uint8Array): Uint8Array {
  const problem = pixelFrameProblem(slot, bytes.length);
  if (problem) throw new RangeError(problem);
  const len = 3 + bytes.length;
  const out = new Uint8Array(5 + len);
  out[0] = 0xaa;
  out[1] = 0x55;
  out[2] = TYPE_PIXEL_FRAME;
  out[3] = len & 0xff;
  out[4] = (len >> 8) & 0xff;
  out[5] = slot;
  u16(out, 6, bytes.length);
  out.set(bytes, 8);
  return out;
}
