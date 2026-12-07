/**
 * LED feedback helpers (ADR 0005 P0): LED state, the "only cache what was
 * really sent" dedup cache and the microtask-coalesced repaint.
 */
// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createCoalescedFlush, createLedFeedbackCache, ledFeedbackState, rgbToHex, type LedFeedbackDriver } from './led-feedback';

/** Fake driver recording what it sends. */
function fakeDriver(status = 'connected') {
  const sent: Array<{ controlId: string; state: unknown }> = [];
  const driver: LedFeedbackDriver & { fail: boolean } = {
    status: { value: status },
    fail: false,
    sendFeedback(fb) {
      if (driver.fail) throw new Error('port gone');
      sent.push(fb);
    },
  };
  return { driver, sent };
}

const RED = { type: 'rgb', r: 255, g: 0, b: 0 } as const;

describe('ledFeedbackState', () => {
  it('scales the color by level, inactive pads to 80 %', () => {
    expect(ledFeedbackState('#ff0000', 1, true)).toEqual(RED);
    expect(ledFeedbackState('#ff0000', 1, false)).toEqual({ type: 'rgb', r: 204, g: 0, b: 0 });
    // Quantized to eighths: 0.3 → 0.25.
    expect(ledFeedbackState('#ff0000', 0.3, true)).toEqual({ type: 'rgb', r: 64, g: 0, b: 0 });
  });
  it('keeps a dimmed inactive pad bright enough to show its hue (~30 %)', () => {
    // Appearance "dim" = 0.35 → 0.375 × 0.8 = 0.3.
    expect(ledFeedbackState('#ff0000', 0.35, false)).toEqual({ type: 'rgb', r: 77, g: 0, b: 0 });
  });
  it('shows white at the level when there is no parsable color', () => {
    expect(ledFeedbackState(null, 1, true)).toEqual({ type: 'rgb', r: 255, g: 255, b: 255 });
    expect(ledFeedbackState('rgb(1, 2, 3)', 0.35, false)).toEqual({ type: 'rgb', r: 77, g: 77, b: 77 });
    expect(ledFeedbackState(null, 0.05, true)).toBe('off');
  });
  it('keeps unassigned pads dark, even when pressed', () => {
    expect(ledFeedbackState(null, 1, true, false)).toBe('off');
    expect(ledFeedbackState('#ff0000', 0.35, false, false)).toBe('off');
  });
  it('formats overrides as hex', () => {
    expect(rgbToHex({ r: 255, g: 16.4, b: -3 })).toBe('#ff1000');
  });
});

describe('createLedFeedbackCache', () => {
  it('dedups identical states', () => {
    const { driver, sent } = fakeDriver();
    const cache = createLedFeedbackCache();
    expect(cache.send(driver, 'pad-0-0', RED)).toBe(true);
    expect(cache.send(driver, 'pad-0-0', RED)).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it('marks nothing as sent while the driver is not connected', () => {
    const { driver, sent } = fakeDriver('connecting');
    const cache = createLedFeedbackCache();
    expect(cache.send(driver, 'pad-0-0', RED)).toBe(false);
    expect(cache.send(null, 'pad-0-1', RED)).toBe(false);
    expect(cache.has('pad-0-0')).toBe(false);
    expect(sent).toHaveLength(0);

    // Once connected, the same state goes out.
    driver.status.value = 'connected';
    expect(cache.send(driver, 'pad-0-0', RED)).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('marks nothing as sent when the driver throws', () => {
    const { driver } = fakeDriver();
    driver.fail = true;
    const cache = createLedFeedbackCache();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(cache.send(driver, 'pad-0-0', RED)).toBe(false);
    expect(cache.has('pad-0-0')).toBe(false);
    warn.mockRestore();
  });

  it('resends everything after reset (reconnect / new device)', () => {
    const { driver, sent } = fakeDriver();
    const cache = createLedFeedbackCache();
    cache.send(driver, 'pad-0-0', RED);
    cache.send(driver, 'pad-0-1', 'on');
    cache.reset();
    cache.send(driver, 'pad-0-0', RED);
    cache.send(driver, 'pad-0-1', 'on');
    expect(sent).toHaveLength(4);
  });
});

describe('createCoalescedFlush', () => {
  it('runs once per tick with the union of the requested parts', async () => {
    const runs: string[][] = [];
    const flush = createCoalescedFlush<'fill' | 'label'>(p => runs.push([...p].sort()));
    flush.schedule('fill');
    flush.schedule('fill');
    flush.schedule('label');
    expect(runs).toHaveLength(0);
    await Promise.resolve();
    expect(runs).toEqual([['fill', 'label']]);

    flush.schedule('fill');
    await Promise.resolve();
    expect(runs).toEqual([['fill', 'label'], ['fill']]);
  });

  it('drops a cancelled run', async () => {
    const run = vi.fn();
    const flush = createCoalescedFlush<'fill'>(run);
    flush.schedule('fill');
    flush.cancel();
    await Promise.resolve();
    expect(run).not.toHaveBeenCalled();
  });
});
