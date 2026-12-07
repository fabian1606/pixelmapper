/**
 * Binary previews of the native engine host (ADR 0005 D3, P5).
 *
 * The engine thread in `src-tauri/src/engine/` sends one preview per
 * display frame over the subscription `Channel` as an `ArrayBuffer`
 * (`preview.rs` → `encode_preview`), all little endian:
 *
 * ```text
 *  0 u8 kind = 1 | 1 u8 version = 1 | 2 u16 flags (bit 0: signatures present)
 *  4 u32 seq            8 f64 elapsedMs        16 f64 wallMs (Date.now() of the frame)
 * 24 f32 beatTime      28 f32 baseBeat         32 f32 speedTimeMs     36 f32 speed
 * 40 u32 signature generation   44 u32 n = signature f32 count   48 u32 m = DMX length   52 u32 0
 * 56 f32 × n signature values (NaN = unavailable)   56 + 4n: u8 × m final DMX
 * ```
 *
 * Events travel on the same channel as JSON objects; `isPreviewMessage`
 * tells the two apart.
 */
import type { EnginePreview } from '../../utils/engine/engine-host';

/** First byte of a preview. */
export const PREVIEW_KIND = 1;
/** Layout version this decoder understands. */
export const PREVIEW_VERSION = 1;
/** Flag bit: the preview carries signature tuples. */
export const PREVIEW_FLAG_SIGNATURES = 0x0001;
/** Header size; the signature values start here. */
export const PREVIEW_HEADER_BYTES = 56;

/** A decoded preview with its flow-control sequence number. */
export interface DecodedPreview {
  /** Sequence number to ack (`engine_preview_ack { seq }`, cumulative). */
  seq: number;
  /** `Date.now()` of the engine frame. */
  wallMs: number;
  /** The preview as the `EngineHost` contract hands it out. */
  preview: EnginePreview;
}

/** True for binary channel messages (previews); events are plain objects. */
export function isPreviewMessage(message: unknown): message is ArrayBuffer | Uint8Array {
  return message instanceof ArrayBuffer || message instanceof Uint8Array;
}

/**
 * Decodes one preview. Accepts an `ArrayBuffer` or any byte view (also at
 * an unaligned offset): the header is read through a `DataView`; the
 * signature values are copied into an aligned buffer of their own.
 *
 * DMX (up to ~1 MB per preview at 1M channels): an `ArrayBuffer` message —
 * what the Tauri channel delivers, a fresh buffer per message that nobody
 * else holds — is used in place (`dmx` is a view into it, no copy); a byte
 * view may belong to someone else, so its DMX is copied. Either way the
 * result owns its data.
 *
 * Returns null for a message that is not a version-1 preview or is
 * truncated (the caller logs it once and skips it).
 */
export function decodePreview(message: ArrayBuffer | Uint8Array, into?: (length: number) => Uint8Array): DecodedPreview | null {
  const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
  if (bytes.byteLength < PREVIEW_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(0) !== PREVIEW_KIND || view.getUint8(1) !== PREVIEW_VERSION) return null;

  const flags = view.getUint16(2, true);
  const sigCount = view.getUint32(44, true);
  const dmxLength = view.getUint32(48, true);
  const dmxStart = PREVIEW_HEADER_BYTES + sigCount * 4;
  if (dmxStart + dmxLength > bytes.byteLength) return null;

  const preview: EnginePreview = {
    // The receiver owns the DMX (the store keeps it as its output buffer):
    // the message buffer itself when it is one, else a copy (see above).
    // `into`: a recycled buffer of the caller (no new external memory kept per preview).
    dmx: into
      ? copyInto(into(dmxLength), bytes.subarray(dmxStart, dmxStart + dmxLength))
      : message instanceof ArrayBuffer
        ? bytes.subarray(dmxStart, dmxStart + dmxLength)
        : bytes.slice(dmxStart, dmxStart + dmxLength),
    elapsedMs: view.getFloat64(8, true),
    clock: {
      beatTime: view.getFloat32(24, true),
      baseBeat: view.getFloat32(28, true),
      speedTimeMs: view.getFloat32(32, true),
      speed: view.getFloat32(36, true),
    },
  };
  if (flags & PREVIEW_FLAG_SIGNATURES) {
    // `slice` yields a fresh, 4-byte aligned buffer whatever the source offset.
    const raw = bytes.slice(PREVIEW_HEADER_BYTES, dmxStart);
    preview.signatures = {
      generation: view.getUint32(40, true),
      values: new Float32Array(raw.buffer, 0, sigCount),
    };
  }
  return { seq: view.getUint32(4, true), wallMs: view.getFloat64(16, true), preview };
}

/** Copies `src` into `target` (same length) and returns `target`. */
function copyInto(target: Uint8Array, src: Uint8Array): Uint8Array {
  target.set(src);
  return target;
}

/**
 * Two DMX buffers used in turn for decoded previews (`decodePreview`'s
 * `into`). Consumers keep at most the latest preview, so the buffer of the
 * one before it can take the next frame. Each channel message is then
 * garbage right after decoding (it dies young instead of being kept as the
 * output buffer until the next frame and promoted, which piled up old
 * external memory and forced full GCs at 1M channels, ~60 MB/s).
 */
export class PreviewDoubleBuffer {
  private buffers: Uint8Array[] = [];
  private next = 0;

  /** The buffer for the next preview (allocated on first use or a length change). */
  take(length: number): Uint8Array {
    let b = this.buffers[this.next];
    if (!b || b.length !== length) b = this.buffers[this.next] = new Uint8Array(length);
    this.next = 1 - this.next;
    return b;
  }
}

/**
 * Encodes a preview in the native layout. Used by tests (the app only
 * decodes); kept next to the decoder so both follow the same table.
 */
export function encodePreview(p: {
  seq: number;
  elapsedMs: number;
  wallMs: number;
  clock: EnginePreview['clock'];
  dmx: Uint8Array;
  signatures?: { generation: number; values: ArrayLike<number> };
}): ArrayBuffer {
  const n = p.signatures?.values.length ?? 0;
  const buffer = new ArrayBuffer(PREVIEW_HEADER_BYTES + n * 4 + p.dmx.length);
  const view = new DataView(buffer);
  view.setUint8(0, PREVIEW_KIND);
  view.setUint8(1, PREVIEW_VERSION);
  view.setUint16(2, p.signatures ? PREVIEW_FLAG_SIGNATURES : 0, true);
  view.setUint32(4, p.seq, true);
  view.setFloat64(8, p.elapsedMs, true);
  view.setFloat64(16, p.wallMs, true);
  view.setFloat32(24, p.clock.beatTime, true);
  view.setFloat32(28, p.clock.baseBeat, true);
  view.setFloat32(32, p.clock.speedTimeMs, true);
  view.setFloat32(36, p.clock.speed, true);
  view.setUint32(40, p.signatures?.generation ?? 0, true);
  view.setUint32(44, n, true);
  view.setUint32(48, p.dmx.length, true);
  for (let i = 0; i < n; i++) view.setFloat32(PREVIEW_HEADER_BYTES + i * 4, p.signatures!.values[i]!, true);
  new Uint8Array(buffer, PREVIEW_HEADER_BYTES + n * 4).set(p.dmx);
  return buffer;
}
