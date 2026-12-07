// @vitest-environment node
/**
 * The golden frame codec: FNV-1a 64 on u32 halves against the published
 * test vectors and a BigInt reference, and the hex / fnv frame rule.
 */
import { describe, expect, it } from 'vitest';
import { encodeFrame, fnv64Hex, frameMismatch, HEX_LIMIT } from './frame-codec';

/** Reference FNV-1a 64 with BigInt. */
function fnvRef(bytes: Uint8Array): string {
  let h = 0xcbf29ce484222325n;
  for (const b of bytes) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return h.toString(16).padStart(16, '0');
}

const text = (s: string) => new TextEncoder().encode(s);

describe('golden frame codec', () => {
  it('matches the FNV-1a 64 test vectors', () => {
    expect(fnv64Hex(text(''))).toBe('cbf29ce484222325');
    expect(fnv64Hex(text('a'))).toBe('af63dc4c8601ec8c');
    expect(fnv64Hex(text('foobar'))).toBe('85944171f73967e8');
  });

  it('matches a BigInt reference on random data', () => {
    let seed = 12345;
    const bytes = new Uint8Array(4096).map(() => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 24);
    for (const n of [1, 7, 512, 4096]) expect(fnv64Hex(bytes.subarray(0, n))).toBe(fnvRef(bytes.subarray(0, n)));
  });

  it('stores hex up to the last non-zero byte, fnv beyond the limit', () => {
    const small = new Uint8Array(1024);
    small[3] = 0xab;
    expect(encodeFrame(16, small)).toEqual({ t: 16, len: 1024, dmx: '000000ab' });
    expect(encodeFrame(0, new Uint8Array(512))).toEqual({ t: 0, len: 512, dmx: '' });
    const large = new Uint8Array(1536);
    large[HEX_LIMIT] = 1;
    expect(encodeFrame(32, large)).toEqual({ t: 32, len: 1536, fnv: fnvRef(large) });
  });

  it('names the first differing byte', () => {
    const a = encodeFrame(5, new Uint8Array([1, 2, 3]));
    const b = encodeFrame(5, new Uint8Array([1, 9, 3]));
    expect(frameMismatch(a, a)).toBeNull();
    expect(frameMismatch(a, b)).toContain('first differing DMX byte 1');
  });
});
