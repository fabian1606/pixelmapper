/**
 * Binary previews of the native engine: the layout of `preview.rs`
 * (`encode_preview`), signatures, alignment and malformed input.
 */
import { describe, expect, it } from 'vitest';
import { decodePreview, encodePreview, isPreviewMessage, PREVIEW_HEADER_BYTES } from './engine-preview';

const CLOCK = { beatTime: 3.5, baseBeat: 1.75, speedTimeMs: 2500, speed: 2 };

/** The header of `encode_preview`, written byte by byte (independent of `encodePreview`). */
function nativeLayout(seq: number, sig: number[], dmx: number[]): ArrayBuffer {
  const buf = new ArrayBuffer(PREVIEW_HEADER_BYTES + sig.length * 4 + dmx.length);
  const v = new DataView(buf);
  v.setUint8(0, 1);
  v.setUint8(1, 1);
  v.setUint16(2, sig.length ? 1 : 0, true);
  v.setUint32(4, seq, true);
  v.setFloat64(8, 1234.5, true);
  v.setFloat64(16, 1_700_000_000_123, true);
  v.setFloat32(24, CLOCK.beatTime, true);
  v.setFloat32(28, CLOCK.baseBeat, true);
  v.setFloat32(32, CLOCK.speedTimeMs, true);
  v.setFloat32(36, CLOCK.speed, true);
  v.setUint32(40, 9, true);
  v.setUint32(44, sig.length, true);
  v.setUint32(48, dmx.length, true);
  sig.forEach((x, i) => v.setFloat32(56 + i * 4, x, true));
  new Uint8Array(buf, 56 + sig.length * 4).set(dmx);
  return buf;
}

describe('native engine previews', () => {
  it('decodes the header, clock and DMX', () => {
    const d = decodePreview(nativeLayout(42, [], [1, 2, 3, 255]))!;
    expect(d.seq).toBe(42);
    expect(d.wallMs).toBe(1_700_000_000_123);
    expect(d.preview.elapsedMs).toBe(1234.5);
    expect(d.preview.clock).toEqual(CLOCK);
    expect([...d.preview.dmx]).toEqual([1, 2, 3, 255]);
    expect(d.preview.signatures).toBeUndefined();
  });

  it('decodes signature tuples with their generation (NaN = unavailable)', () => {
    const d = decodePreview(nativeLayout(1, [0.5, 1, Number.NaN], [7]))!;
    expect(d.preview.signatures!.generation).toBe(9);
    const values = [...d.preview.signatures!.values];
    expect(values.slice(0, 2)).toEqual([0.5, 1]);
    expect(Number.isNaN(values[2])).toBe(true);
    expect([...d.preview.dmx]).toEqual([7]);
  });

  it('reads previews at an unaligned offset and returns owned, aligned copies', () => {
    const src = new Uint8Array(nativeLayout(5, [0.25, 0.75, 1], [10, 20]));
    const host = new Uint8Array(src.length + 3);
    host.set(src, 3);
    const view = host.subarray(3);
    const d = decodePreview(view)!;
    expect(d.seq).toBe(5);
    expect([...d.preview.signatures!.values]).toEqual([0.25, 0.75, 1]);
    expect(d.preview.signatures!.values.byteOffset % 4).toBe(0);
    // Owned: changing the message afterwards does not change the preview.
    host.fill(0);
    expect([...d.preview.dmx]).toEqual([10, 20]);
    expect(d.preview.signatures!.values[0]).toBe(0.25);
  });

  it('uses the DMX of an ArrayBuffer message in place (no 1 MB copy per preview)', () => {
    const buffer = nativeLayout(6, [0.5], [1, 2, 3]);
    const d = decodePreview(buffer)!;
    expect(d.preview.dmx.buffer).toBe(buffer);
    expect([...d.preview.dmx]).toEqual([1, 2, 3]);
    expect(d.preview.signatures!.values.buffer).not.toBe(buffer);
  });

  it('rejects other kinds, versions and truncated messages', () => {
    const good = nativeLayout(1, [1], [1, 2]);
    const kind = new Uint8Array(good.slice(0));
    kind[0] = 2;
    const version = new Uint8Array(good.slice(0));
    version[1] = 9;
    expect(decodePreview(kind)).toBeNull();
    expect(decodePreview(version)).toBeNull();
    expect(decodePreview(good.slice(0, good.byteLength - 1))).toBeNull();
    expect(decodePreview(new ArrayBuffer(10))).toBeNull();
  });

  it('test encoder writes the native layout byte for byte', () => {
    const buf = encodePreview({
      seq: 3, elapsedMs: 1234.5, wallMs: 1_700_000_000_123, clock: CLOCK,
      dmx: new Uint8Array([4, 5]), signatures: { generation: 9, values: [0.5] },
    });
    expect(new Uint8Array(buf)).toEqual(new Uint8Array(nativeLayout(3, [0.5], [4, 5])));
  });

  it('tells previews from events', () => {
    expect(isPreviewMessage(new ArrayBuffer(1))).toBe(true);
    expect(isPreviewMessage(new Uint8Array(1))).toBe(true);
    expect(isPreviewMessage({ type: 'sink.stats' })).toBe(false);
  });
});

describe('recycled preview buffers (desktop)', () => {
  const clock = { beatTime: 0, baseBeat: 0, speedTimeMs: 0, speed: 1 };
  it('decodes into two buffers in turn; the latest preview is never overwritten by the next', async () => {
    const { PreviewDoubleBuffer } = await import('./engine-preview');
    const buffers = new PreviewDoubleBuffer();
    const frame = (v: number, n = 1024) => encodePreview({ seq: v, elapsedMs: 0, wallMs: 0, clock, dmx: new Uint8Array(n).fill(v) });
    const a = decodePreview(frame(1), n => buffers.take(n))!.preview.dmx;
    const b = decodePreview(frame(2), n => buffers.take(n))!.preview.dmx;
    expect(a[0]).toBe(1);
    expect(b[0]).toBe(2);
    const c = decodePreview(frame(3), n => buffers.take(n))!.preview.dmx;
    // The third frame reuses the first frame's buffer; the second (held by consumers until now) stays intact.
    expect(c.buffer).toBe(a.buffer);
    expect(b[0]).toBe(2);
    expect(c[0]).toBe(3);
    // A resized patch gets a buffer of the new length.
    const d = decodePreview(frame(4, 2048), n => buffers.take(n))!.preview.dmx;
    expect(d.length).toBe(2048);
    expect(d[2047]).toBe(4);
  });
});
