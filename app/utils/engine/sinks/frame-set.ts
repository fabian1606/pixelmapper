/**
 * Binary DMX frame set of the Art-Net bridge contract (§7,
 * `architecture/artnet-bridge-ws-protocol.md`), encoded in the engine
 * worker. Same layout as the connector's encoder
 * (`extensions/connector-artnet/bridge/frame-set.ts`, parity-tested):
 * `"PM"`, kind 0x01, flags (bit 0 = ArtSync), count u16 LE, then per entry
 * route u16 LE, length u16 LE and the slot bytes.
 */

/** Header bytes before the first entry. */
const HEADER_BYTES = 6;
/** Bytes before the slot data of every entry. */
const ENTRY_HEADER_BYTES = 4;
/** Largest DMX payload of one entry. */
export const MAX_DMX_LENGTH = 512;

/** One routed universe: route id (1–65535) and its slot bytes. */
export interface FrameSetEntry {
  route: number;
  data: Uint8Array;
}

/** Encodes a frame set (entries with empty data or invalid routes are skipped). */
export function encodeFrameSet(entries: readonly FrameSetEntry[], sync: boolean): Uint8Array {
  let count = 0;
  let size = HEADER_BYTES;
  for (const e of entries) {
    if (e.data.length === 0 || e.route < 1 || e.route > 0xffff) continue;
    count++;
    size += ENTRY_HEADER_BYTES + Math.min(e.data.length, MAX_DMX_LENGTH);
  }
  const out = new Uint8Array(size);
  out[0] = 0x50; // 'P'
  out[1] = 0x4d; // 'M'
  out[2] = 0x01;
  out[3] = sync ? 0x01 : 0;
  out[4] = count & 0xff;
  out[5] = (count >> 8) & 0xff;
  let o = HEADER_BYTES;
  for (const e of entries) {
    if (e.data.length === 0 || e.route < 1 || e.route > 0xffff) continue;
    const len = Math.min(e.data.length, MAX_DMX_LENGTH);
    out[o] = e.route & 0xff;
    out[o + 1] = (e.route >> 8) & 0xff;
    out[o + 2] = len & 0xff;
    out[o + 3] = (len >> 8) & 0xff;
    out.set(e.data.subarray(0, len), o + ENTRY_HEADER_BYTES);
    o += ENTRY_HEADER_BYTES + len;
  }
  return out;
}

/** Bytes of one universe entry (header + 512 slots) in a frame set. */
const UNIVERSE_ENTRY_BYTES = ENTRY_HEADER_BYTES + MAX_DMX_LENGTH;

/** Size of a frame set with `count` full-universe entries (`writeUniverseFrameSet`). */
export function universeFrameSetSize(count: number): number {
  return HEADER_BYTES + count * UNIVERSE_ENTRY_BYTES;
}

/**
 * Writes a frame set of full universes straight from the rendered frame into
 * `out` (exactly `universeFrameSetSize(routes.length)` bytes, reusable
 * between frames): entry `i` = route `routes[i]` with the 512 bytes of
 * `dmx` at `offsets[i]`. Same bytes as `encodeFrameSet` with the matching
 * entries (parity-tested), without per-frame entry objects or a new buffer.
 * The caller guarantees valid routes (1–65535) and `offsets[i] + 512 ≤ dmx.length`.
 */
export function writeUniverseFrameSet(out: Uint8Array, routes: Uint16Array, offsets: Uint32Array, dmx: Uint8Array, sync: boolean): void {
  const count = routes.length;
  out[0] = 0x50; // 'P'
  out[1] = 0x4d; // 'M'
  out[2] = 0x01;
  out[3] = sync ? 0x01 : 0;
  out[4] = count & 0xff;
  out[5] = (count >> 8) & 0xff;
  let o = HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    const route = routes[i]!;
    const from = offsets[i]!;
    out[o] = route & 0xff;
    out[o + 1] = (route >> 8) & 0xff;
    out[o + 2] = MAX_DMX_LENGTH & 0xff;
    out[o + 3] = (MAX_DMX_LENGTH >> 8) & 0xff;
    out.set(dmx.subarray(from, from + MAX_DMX_LENGTH), o + ENTRY_HEADER_BYTES);
    o += UNIVERSE_ENTRY_BYTES;
  }
}
