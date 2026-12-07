/**
 * Canvas frame helpers: only the DMX range the visible fixtures read is
 * copied into the canvas, and draw requests coalesce to one per frame.
 */
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { CanvasFrameScheduler, drawCanvasFrame, type CanvasFrameTarget } from './canvas-frame';

/** Fake canvas reading DMX [lo, hi) and recording what it drew. */
function fakeCanvas(lo: number, hi: number) {
  const input = new Uint8Array(16);
  const drawn: number[] = [];
  const target: CanvasFrameTarget = {
    prepare_frame: () => new Uint32Array([lo, hi]),
    dmx_input: (len: number) => { expect(len).toBe(16); return input; },
    render_prepared: (elapsed: number) => { drawn.push(elapsed); },
  };
  return { target, input, drawn };
}

describe('drawCanvasFrame', () => {
  it('copies only the needed DMX range', () => {
    const { target, input, drawn } = fakeCanvas(4, 8);
    const dmx = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    drawCanvasFrame(target, dmx, 42);
    expect(Array.from(input)).toEqual([0, 0, 0, 0, 5, 6, 7, 8, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(drawn).toEqual([42]);
  });

  it('skips the copy without visible channels but still sizes the input', () => {
    const { target, input } = fakeCanvas(0, 0);
    const spy = vi.spyOn(target, 'dmx_input');
    drawCanvasFrame(target, new Uint8Array(16).fill(9), 0);
    expect(input.every(v => v === 0)).toBe(true);
    expect(spy).toHaveBeenCalledWith(16);
  });
});

describe('CanvasFrameScheduler', () => {
  it('draws once per frame however often it is requested', () => {
    const frames: Array<() => void> = [];
    const draw = vi.fn();
    const s = new CanvasFrameScheduler(draw, cb => frames.push(cb));
    s.requestFrame();
    s.requestFrame();
    s.requestFrame();
    expect(frames).toHaveLength(1);
    frames.shift()!();
    expect(draw).toHaveBeenCalledTimes(1);
    s.requestFrame();
    expect(frames).toHaveLength(1);
  });

  it('keeps scheduling after a failing draw', () => {
    const frames: Array<() => void> = [];
    const s = new CanvasFrameScheduler(() => { throw new Error('boom'); }, cb => frames.push(cb));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    s.requestFrame();
    frames.shift()!();
    s.requestFrame();
    expect(frames).toHaveLength(1);
    err.mockRestore();
  });
});
