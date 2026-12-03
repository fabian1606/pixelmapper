import { describe, it, expect } from 'vitest';
import { Fixture } from './core/fixture';
import type { Channel } from './core/channel';
import { buildHighlightSlots, encodeHighlight, HIGHLIGHT_HALF_PERIOD_MS } from './highlight-overlay';

/** Minimal channel with a static value. */
function channel(partial: Partial<Channel> & Pick<Channel, 'type' | 'role' | 'addressOffset'>): Channel {
  return {
    colorValue: '#FFFFFF',
    defaultValue: 0,
    chaserConfig: {
      stepValues: [0],
      stepsCount: 1,
      activeEditStep: 0,
      isPlaying: false,
      stepDuration: { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0 },
      fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 },
    },
    ...partial,
  };
}

/** RGB-only fixture (like an X-Tube pixel) at `startAddress`. */
function rgbFixture(startAddress: number): Fixture {
  return new Fixture('rgb', [
    channel({ type: 'RED', role: 'COLOR', addressOffset: 0 }),
    channel({ type: 'GREEN', role: 'COLOR', addressOffset: 1 }),
    channel({ type: 'BLUE', role: 'COLOR', addressOffset: 2 }),
  ], startAddress);
}

// The blink itself is applied by the engine (ADR 0005 D1): golden tests in
// output-layers.test.ts and rs-engine/core/src/output_layers_tests.rs.
describe('highlight overlay', () => {
  it('blinks RGB-only fixtures white and dark, nothing else', () => {
    const slots = buildHighlightSlots([rgbFixture(513)]);
    expect(slots).toEqual([
      { index: 512, on: 255, off: 0 },
      { index: 513, on: 255, off: 0 },
      { index: 514, on: 255, off: 0 },
    ]);
  });

  it('keeps the shutter open in the off phase', () => {
    const fixture = new Fixture('spot', [
      channel({ type: 'DIMMER', role: 'DIMMER', addressOffset: 0 }),
      channel({
        type: 'STROBE',
        role: 'SHUTTER',
        addressOffset: 1,
        // 0–9 open, rest strobe → open value is the middle of 0–9.
        renderInfo: { ranges: [
          { kind: 'shutter', min: 0, max: 9, freqStart: 0, freqEnd: 0 },
          { kind: 'shutter', min: 10, max: 255, freqStart: 1, freqEnd: 20 },
        ] },
      }),
    ], 1);
    expect(buildHighlightSlots([fixture])).toEqual([
      { index: 0, on: 255, off: 0 },
      { index: 1, on: 5, off: 5 },
    ]);
  });

  it('encodes packet 0x1A: f32 half period, u32 count, { u32 index, u8 on, u8 off }', () => {
    const bytes = encodeHighlight([{ index: 513, on: 255, off: 0 }, { index: 70000, on: 5, off: 5 }]);
    const view = new DataView(bytes.buffer);
    expect(bytes.length).toBe(8 + 2 * 6);
    expect(view.getFloat32(0, true)).toBe(HIGHLIGHT_HALF_PERIOD_MS);
    expect(view.getUint32(4, true)).toBe(2);
    expect([view.getUint32(8, true), bytes[12], bytes[13]]).toEqual([513, 255, 0]);
    expect([view.getUint32(14, true), bytes[18], bytes[19]]).toEqual([70000, 5, 5]);
    // No slots = no highlight (8-byte header only).
    expect([...encodeHighlight([], 100)]).toEqual([...new Uint8Array(new Float32Array([100]).buffer), 0, 0, 0, 0]);
  });
});
