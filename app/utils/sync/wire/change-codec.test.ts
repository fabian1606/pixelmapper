// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { randomBaseProject, randomChange, type ChangeSide, type Rand } from '~/utils/sync/sync-rebase-random-changes';
import { COMPRESSED_KEY, decodeChangePayload, encodeChangePayload, isCompressedPayload } from './change-codec';
import { DeflateJsonWriter, inflateJson } from './deflate-json';

/**
 * Wire codec of change payloads: whatever a receiver decodes must be exactly
 * what the former plain push delivered (the payload's JSON), for every
 * command / live-op payload shape, compressed or not.
 */

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Seeded PRNG (mulberry32). */
function rng(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What the server stores and returns: JSON in, JSON out (jsonb). */
const viaServer = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Old path (reference encoder): the plain payload, as the client pushed it before. */
const oldEncode = (_type: string, payload: unknown) => payload;

/** Received payload text through `encode` → server → decode. */
function received(encode: (type: string, payload: unknown) => unknown, type: string, payload: unknown): string {
  return JSON.stringify(decodeChangePayload(type, viaServer(encode(type, payload))));
}

/** Repeat a channel payload's changes so it is large (forces compression). */
function enlarge(payload: { changes: unknown[] }, times: number): { changes: unknown[] } {
  const changes: unknown[] = [];
  for (let i = 0; i < times; i++) for (const c of payload.changes) changes.push(viaServer(c));
  return { changes };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('change codec', () => {
  it('random payloads of every type decode to exactly the old payload (compressed and plain)', () => {
    let compressed = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const rand = rng(seed);
      const base = randomBaseProject(rand);
      const side: ChangeSide = { prefix: 'p', counter: 0, hot: [] };
      for (let i = 0; i < 40; i++) {
        const change = randomChange(rand, base, side);
        const reference = received(oldEncode, change.type, change.payload);
        // Default threshold, forced compression, and a large variant of channel payloads.
        expect(received((t, p) => encodeChangePayload(t, p), change.type, change.payload)).toBe(reference);
        const forced = encodeChangePayload(change.type, change.payload, { minChars: 0 });
        if (isCompressedPayload(forced)) compressed++;
        expect(JSON.stringify(decodeChangePayload(change.type, viaServer(forced)))).toBe(reference);
        if (change.type === 'SetChannelValues' || change.type === 'SetChannelRange') {
          const big = enlarge(change.payload as { changes: unknown[] }, 50 + Math.floor(rand() * 50));
          const wire = encodeChangePayload(change.type, big);
          expect(isCompressedPayload(wire)).toBe(true);
          expect(received((t, p) => encodeChangePayload(t, p), change.type, big)).toBe(received(oldEncode, change.type, big));
        }
      }
    }
    expect(compressed).toBeGreaterThan(100);
  });

  it('composite children with channel changes round-trip (columnar inside the composite)', () => {
    const rand = rng(7);
    const base = randomBaseProject(rand);
    const side: ChangeSide = { prefix: 'p', counter: 0, hot: [] };
    const children: Array<{ commandType: string; payload: unknown }> = [];
    while (children.length < 12) {
      const c = randomChange(rand, base, side);
      children.push({ commandType: c.type, payload: c.type === 'SetChannelValues' ? enlarge(c.payload as { changes: unknown[] }, 80) : c.payload });
    }
    const payload = { label: 'Edit', actor: 'user', id: 'cmp-1', children, extra: undefined };
    const wire = encodeChangePayload('Composite', payload);
    expect(isCompressedPayload(wire)).toBe(true);
    expect(received((t, p) => encodeChangePayload(t, p), 'Composite', payload)).toBe(received(oldEncode, 'Composite', payload));
  });

  it('keeps payloads that are not the exact channel shape on the generic path', () => {
    const odd = { changes: Array.from({ length: 200 }, (_, i) => ({ channelIndex: i, fixtureId: `f-${i % 7}`, before: { a: 1 }, after: { a: 2 }, note: undefined, x: -0, y: NaN })) };
    const wire = encodeChangePayload('SetChannelValues', odd);
    expect(isCompressedPayload(wire)).toBe(true);
    expect(received((t, p) => encodeChangePayload(t, p), 'SetChannelValues', odd)).toBe(JSON.stringify(odd));
  });

  it('small payloads stay plain; plain payloads pass decode unchanged', () => {
    expect(encodeChangePayload('engine.master', { level: 0.5 })).toEqual({ level: 0.5 });
    expect(decodeChangePayload('engine.master', { level: 0.5 })).toEqual({ level: 0.5 });
    // A key that merely looks like the wrapper but is not exactly it stays a payload.
    const lookalike = { [COMPRESSED_KEY]: 'abc', other: 1 };
    expect(decodeChangePayload('X', lookalike)).toBe(lookalike);
  });

  it('a corrupt compressed payload throws (callers fall back to the stored value)', () => {
    expect(() => decodeChangePayload('X', { [COMPRESSED_KEY]: 'AAAA' })).toThrow();
  });

  it('streams JSON identical to JSON.stringify, also past the native leaf depth', () => {
    const deep = { a: [1, { b: [undefined, () => 1, { c: { d: { e: [1, 2, { f: new Date(0) }] } } }] }], g: undefined, h: new Number(3), i: 'x"y' };
    const w = new DeflateJsonWriter();
    w.value(deep);
    expect(JSON.stringify(inflateJson(w.finish()))).toBe(JSON.stringify(deep));
  });
});
