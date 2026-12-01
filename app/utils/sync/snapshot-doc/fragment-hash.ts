/**
 * Fast synchronous 128-bit hash of a string (MurmurHash3 x86_128 over the
 * UTF-16 code units, two units per 32-bit word), as 32 lower-case hex chars.
 *
 * Used for the leaves of the snapshot hash tree (one per fixture fragment)
 * and for content-addressed IndexedDB chunk keys. Not cryptographic: the
 * root of the tree is SHA-256 over these digests; with 128 bits an
 * accidental collision among a project's fragments (≤ ~10^6) has a
 * probability below 10^-26.
 */

// ── Constants ────────────────────────────────────────────────────────────────

const C1 = 0x239b961b;
const C2 = 0xab0e9789;
const C3 = 0x38b34ae5;
const C4 = 0xa1e38b93;

// ── Helpers ──────────────────────────────────────────────────────────────────

/** 32-bit rotate left. */
function rotl(x: number, r: number): number {
  return (x << r) | (x >>> (32 - r));
}

/** Final avalanche of one lane. */
function fmix(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h;
}

/** 8 hex chars of a 32-bit lane. */
function hex(x: number): string {
  return (x >>> 0).toString(16).padStart(8, '0');
}

// ── Hash ─────────────────────────────────────────────────────────────────────

/** 128-bit hash of `text` as 32 hex chars (deterministic across runs). */
export function hash128(text: string, seed = 0): string {
  let h1 = seed | 0;
  let h2 = seed | 0;
  let h3 = seed | 0;
  let h4 = seed | 0;
  const len = text.length;
  // Blocks of 8 code units = four 32-bit words.
  const blocks = len - (len % 8);
  let i = 0;
  for (; i < blocks; i += 8) {
    let k1 = text.charCodeAt(i) | (text.charCodeAt(i + 1) << 16);
    let k2 = text.charCodeAt(i + 2) | (text.charCodeAt(i + 3) << 16);
    let k3 = text.charCodeAt(i + 4) | (text.charCodeAt(i + 5) << 16);
    let k4 = text.charCodeAt(i + 6) | (text.charCodeAt(i + 7) << 16);

    k1 = Math.imul(rotl(Math.imul(k1, C1), 15), C2);
    h1 ^= k1;
    h1 = rotl(h1, 19) + h2 | 0;
    h1 = Math.imul(h1, 5) + 0x561ccd1b | 0;

    k2 = Math.imul(rotl(Math.imul(k2, C2), 16), C3);
    h2 ^= k2;
    h2 = rotl(h2, 17) + h3 | 0;
    h2 = Math.imul(h2, 5) + 0x0bcaa747 | 0;

    k3 = Math.imul(rotl(Math.imul(k3, C3), 17), C4);
    h3 ^= k3;
    h3 = rotl(h3, 15) + h4 | 0;
    h3 = Math.imul(h3, 5) + 0x96cd1c35 | 0;

    k4 = Math.imul(rotl(Math.imul(k4, C4), 18), C1);
    h4 ^= k4;
    h4 = rotl(h4, 13) + h1 | 0;
    h4 = Math.imul(h4, 5) + 0x32ac3b17 | 0;
  }
  // Tail: up to 7 code units, packed like the blocks.
  const rest = len - i;
  if (rest > 0) {
    const w = (o: number) => (i + o < len ? text.charCodeAt(i + o) : 0);
    let k1 = w(0) | (w(1) << 16);
    let k2 = w(2) | (w(3) << 16);
    let k3 = w(4) | (w(5) << 16);
    let k4 = w(6) << 0;
    if (rest > 6) { k4 = Math.imul(rotl(Math.imul(k4, C4), 18), C1); h4 ^= k4; }
    if (rest > 4) { k3 = Math.imul(rotl(Math.imul(k3, C3), 17), C4); h3 ^= k3; }
    if (rest > 2) { k2 = Math.imul(rotl(Math.imul(k2, C2), 16), C3); h2 ^= k2; }
    k1 = Math.imul(rotl(Math.imul(k1, C1), 15), C2);
    h1 ^= k1;
  }
  // Finalization (length in code units).
  h1 ^= len; h2 ^= len; h3 ^= len; h4 ^= len;
  h1 = h1 + h2 + h3 + h4 | 0;
  h2 = h2 + h1 | 0;
  h3 = h3 + h1 | 0;
  h4 = h4 + h1 | 0;
  h1 = fmix(h1); h2 = fmix(h2); h3 = fmix(h3); h4 = fmix(h4);
  h1 = h1 + h2 + h3 + h4 | 0;
  h2 = h2 + h1 | 0;
  h3 = h3 + h1 | 0;
  h4 = h4 + h1 | 0;
  return hex(h1) + hex(h2) + hex(h3) + hex(h4);
}
