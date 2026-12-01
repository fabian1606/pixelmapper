/**
 * Parity of the worker's ESP encoders (`esp-encoding.ts`) with the
 * connector's (`extensions/connector-esp/protocol.ts`): the worker sends
 * exactly the bytes the legacy path sends, byte for byte.
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { EspStripLayout } from '@pixelmapper/extension-api';
import * as worker from './esp-encoding';
import * as connector from '~~/extensions/connector-esp/protocol';

/** Layout lists covering the encoder's edge cases. */
const LAYOUTS: Record<string, EspStripLayout[]> = {
  'empty': [],
  'one WS2812B strip': [{ pin: 7, chipType: 'WS2812B', ledCount: 300, groupSize: 1, ledsPerMeter: 60 }],
  'every chip type': ['WS2812B', 'WS2811', 'SK6812-RGB', 'SK6812-RGBW', 'APA102'].map((chipType, i) => ({ pin: i, chipType, ledCount: 10 + i, groupSize: 2, ledsPerMeter: 30 })),
  'unknown chip type': [{ pin: 4, chipType: 'TM1814', ledCount: 8, groupSize: 1, ledsPerMeter: 8 }],
  'groupSize 0 and negative': [
    { pin: 1, chipType: 'WS2812B', ledCount: 5, groupSize: 0, ledsPerMeter: 5 },
    { pin: 2, chipType: 'WS2812B', ledCount: 5, groupSize: -3, ledsPerMeter: 5 },
  ],
  'clamping and rounding': [
    { pin: 300, chipType: 'WS2812B', ledCount: 70000, groupSize: 1.6, ledsPerMeter: -4 },
    { pin: 5, chipType: 'APA102', ledCount: 2.4, groupSize: 65536, ledsPerMeter: 59.5 },
  ],
  'more than 255 slots': Array.from({ length: 260 }, (_, i) => ({ pin: i, chipType: 'WS2811', ledCount: i, groupSize: 1, ledsPerMeter: 30 })),
};

describe('ESP encoding parity (worker vs. connector)', () => {
  it('encodes the same packet type ids', () => {
    expect(worker.TYPE_STRIP_SLOTS).toBe(connector.TYPE_STRIP_SLOTS);
    expect(worker.TYPE_PIXEL_FRAME).toBe(connector.TYPE_PIXEL_FRAME);
  });

  for (const [name, layouts] of Object.entries(LAYOUTS)) {
    it(`stripSlots: ${name}`, () => {
      expect(Array.from(worker.stripSlots(layouts))).toEqual(Array.from(connector.stripSlots(layouts)));
    });
  }

  it('pixelFrame: empty, RGB, RGBW, highest slot and long strips', () => {
    const cases: Array<[number, Uint8Array]> = [
      [0, new Uint8Array(0)],
      [1, Uint8Array.from([1, 2, 3])],
      [2, Uint8Array.from({ length: 16 }, (_, i) => 255 - i)],
      [254, Uint8Array.from([9, 9, 9])],
      [0, Uint8Array.from({ length: 1500 }, (_, i) => i & 0xff)],
      [3, new Uint8Array(worker.MAX_PIXEL_FRAME_BYTES).fill(5)],
    ];
    for (const [slot, bytes] of cases) {
      expect(Array.from(worker.pixelFrame(slot, bytes))).toEqual(Array.from(connector.pixelFrame(slot, bytes)));
    }
  });

  it('pixelFrame refuses what the firmware format cannot carry (no wrapping), with the same rule', () => {
    expect(worker.MAX_STRIP_SLOTS).toBe(connector.MAX_STRIP_SLOTS);
    expect(worker.MAX_PIXEL_FRAME_BYTES).toBe(connector.MAX_PIXEL_FRAME_BYTES);
    for (const [slot, len] of [[255, 3], [259, 3], [0, worker.MAX_PIXEL_FRAME_BYTES + 1]] as const) {
      expect(worker.pixelFrameProblem(slot, len)).toBe(connector.pixelFrameProblem(slot, len));
      expect(worker.pixelFrameProblem(slot, len)).not.toBeNull();
      expect(() => worker.pixelFrame(slot, new Uint8Array(len))).toThrow(RangeError);
      expect(() => connector.pixelFrame(slot, new Uint8Array(len))).toThrow(RangeError);
    }
  });

  it('pixelFrame of a subarray view encodes only the view', () => {
    const dmx = Uint8Array.from({ length: 64 }, (_, i) => i);
    const view = dmx.subarray(10, 22);
    expect(Array.from(worker.pixelFrame(0, view))).toEqual(Array.from(connector.pixelFrame(0, view)));
    expect(Array.from(worker.pixelFrame(0, view).subarray(8))).toEqual(Array.from(view));
  });
});
