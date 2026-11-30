/**
 * Golden frame file format (rs-engine/core/tests/fixtures/golden/README.md).
 *
 * A recorded frame is stored as readable hex of its bytes up to the last
 * non-zero byte when that prefix is at most `HEX_LIMIT` bytes, otherwise as
 * the FNV-1a 64 of all `len` bytes. A scenario's `digest` is the FNV-1a 64
 * over every rendered frame (u32 LE length + bytes each), recorded or not.
 */

// ── Types ───────────────────────────────────────

/** One recorded frame: hex prefix or FNV-1a 64 of the full frame. */
export type GoldenFrame =
  | { t: number; len: number; dmx: string }
  | { t: number; len: number; fnv: string };

/** One scenario's recording. */
export interface GoldenScenario {
  name: string;
  description: string;
  frames: GoldenFrame[];
  digest: string;
}

/** One golden file (`ts/<group>.json`). */
export interface GoldenFile {
  source: 'ts' | 'rust';
  scenarios: GoldenScenario[];
}

/** Largest hex prefix stored readable (bytes). */
export const HEX_LIMIT = 1024;

// ── FNV-1a 64 ───────────────────────────────────

/**
 * Incremental FNV-1a 64 (offset 0xcbf29ce484222325, prime 0x100000001b3),
 * computed on two u32 halves: h × prime = h × 0x1b3 + (h << 40).
 */
export class Fnv64 {
  private hi = 0xcbf29ce4;
  private lo = 0x84222325;

  /** Folds one byte into the hash. */
  byte(b: number): void {
    const lo = (this.lo ^ (b & 0xff)) >>> 0;
    // lo × 0x1b3 < 2^41: exact in a double.
    const pl = lo * 0x1b3;
    const carry = Math.floor(pl / 0x100000000);
    this.hi = (Math.imul(this.hi, 0x1b3) + carry + (lo << 8)) >>> 0;
    this.lo = pl >>> 0;
  }

  /** Folds every byte of `bytes`. */
  bytes(bytes: Uint8Array): void {
    for (let i = 0; i < bytes.length; i++) this.byte(bytes[i]!);
  }

  /** Folds a u32 little endian. */
  u32(v: number): void {
    for (let k = 0; k < 4; k++) this.byte((v >>> (8 * k)) & 0xff);
  }

  /** Lowercase hex, 16 digits. */
  hex(): string {
    return this.hi.toString(16).padStart(8, '0') + this.lo.toString(16).padStart(8, '0');
  }
}

/** FNV-1a 64 of `bytes` as 16 lowercase hex digits. */
export function fnv64Hex(bytes: Uint8Array): string {
  const h = new Fnv64();
  h.bytes(bytes);
  return h.hex();
}

// ── Frames ──────────────────────────────────────

/** Lowercase hex of bytes. */
export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

/** Encodes a rendered frame at time `t` by the hex / fnv rule. */
export function encodeFrame(t: number, frame: Uint8Array): GoldenFrame {
  let end = frame.length;
  while (end > 0 && frame[end - 1] === 0) end--;
  if (end <= HEX_LIMIT) return { t, len: frame.length, dmx: toHex(frame.subarray(0, end)) };
  return { t, len: frame.length, fnv: fnv64Hex(frame) };
}

/**
 * First difference between an expected and an actual frame as a message, or
 * null when they match (time, length, bytes).
 */
export function frameMismatch(expected: GoldenFrame, actual: GoldenFrame): string | null {
  if (expected.t !== actual.t) return `time ${actual.t} instead of ${expected.t}`;
  if (expected.len !== actual.len) return `t=${expected.t}: length ${actual.len} instead of ${expected.len}`;
  if ('dmx' in expected && 'dmx' in actual) {
    if (expected.dmx === actual.dmx) return null;
    const a = expected.dmx, b = actual.dmx;
    let i = 0;
    while (i < a.length && i < b.length && a.slice(i, i + 2) === b.slice(i, i + 2)) i += 2;
    const at = i / 2;
    const exp = a.slice(i, i + 2) || '00', got = b.slice(i, i + 2) || '00';
    return `t=${expected.t}: first differing DMX byte ${at} (universe ${Math.floor(at / 512) + 1}, channel ${(at % 512) + 1}): expected 0x${exp}, got 0x${got}`;
  }
  if ('fnv' in expected && 'fnv' in actual) {
    return expected.fnv === actual.fnv ? null : `t=${expected.t}: frame FNV ${actual.fnv} instead of ${expected.fnv}`;
  }
  return `t=${expected.t}: frame stored as ${'dmx' in expected ? 'hex' : 'fnv'} but rendered as ${'dmx' in actual ? 'hex' : 'fnv'}`;
}

// ── Files ───────────────────────────────────────

/** Serializes a golden file: one line per frame (stable, readable diffs). */
export function serializeGolden(file: GoldenFile): string {
  const scenarios = file.scenarios.map((s) => {
    const frames = s.frames.map(f => `        ${JSON.stringify(f)}`).join(',\n');
    return [
      '    {',
      `      "name": ${JSON.stringify(s.name)},`,
      `      "description": ${JSON.stringify(s.description)},`,
      `      "frames": [\n${frames}\n      ],`,
      `      "digest": ${JSON.stringify(s.digest)}`,
      '    }',
    ].join('\n');
  });
  return `{\n  "source": ${JSON.stringify(file.source)},\n  "scenarios": [\n${scenarios.join(',\n')}\n  ]\n}\n`;
}
