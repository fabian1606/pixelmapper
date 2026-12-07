import { describe, expect, it } from 'vitest';
import { PreviewBufferPool } from './preview-buffer-pool';

/** Recycled preview buffers: reuse, size changes, bounded pool. */
describe('PreviewBufferPool', () => {
  it('copies into a handed-back buffer of the same length, else allocates', () => {
    const pool = new PreviewBufferPool();
    const view = new Uint8Array(1024).map((_, i) => i & 0xff);
    const first = pool.copy(view);
    expect(Array.from(first)).toEqual(Array.from(view));
    expect(pool.stats).toEqual({ reused: 0, allocated: 1 });
    pool.give(first.buffer as ArrayBuffer);
    view[3] = 99;
    const second = pool.copy(view);
    expect(second.buffer).toBe(first.buffer);
    expect(second[3]).toBe(99);
    expect(pool.stats.reused).toBe(1);
  });

  it('drops buffers of another length (patch resized) and detached ones', () => {
    const pool = new PreviewBufferPool();
    pool.give(new ArrayBuffer(512));
    pool.give(new ArrayBuffer(0));
    const out = pool.copy(new Uint8Array(2048).fill(7));
    expect(out.length).toBe(2048);
    expect(out[2047]).toBe(7);
    expect(pool.stats).toEqual({ reused: 0, allocated: 1 });
  });

  it('keeps at most three buffers', () => {
    const pool = new PreviewBufferPool();
    for (let i = 0; i < 10; i++) pool.give(new ArrayBuffer(16));
    for (let i = 0; i < 4; i++) pool.copy(new Uint8Array(16));
    expect(pool.stats).toEqual({ reused: 3, allocated: 1 });
  });
});
