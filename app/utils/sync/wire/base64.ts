/**
 * Base64 for compressed wire payloads (`change-codec.ts`, `snapshot-codec.ts`).
 *
 * Works in browsers, Bun and Node without `Buffer`: bytes go through
 * `btoa` / `atob` in slices, so megabyte payloads never build one argument
 * list per byte.
 */

// ── Constants ────────────────────────────────────────────────────────────────

/** Bytes per `String.fromCharCode` call (a multiple of 3: no padding inside). */
const ENCODE_SLICE = 3 * 8192;

// ── Encode / decode ──────────────────────────────────────────────────────────

/** Standard base64 (with padding) of `bytes`. */
export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += ENCODE_SLICE) {
    const slice = bytes.subarray(i, Math.min(i + ENCODE_SLICE, bytes.length));
    // Latin-1 string of the slice; btoa encodes it 1:1.
    parts.push(btoa(String.fromCharCode.apply(null, slice as unknown as number[])));
  }
  return parts.join('');
}

/** Bytes of a standard base64 string; throws on invalid input (like `atob`). */
export function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
