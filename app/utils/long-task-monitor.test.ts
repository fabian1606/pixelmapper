// @vitest-environment node
/**
 * Dev-only long-task monitor (ADR 0005 D8): the timer-gap fallback used in
 * WebKit (no `longtask` entries) and the attribution to `trace()` measures.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { overlappingMeasures, startLongTaskMonitor } from './long-task-monitor';

/** Blocks the thread for `ms` (a synthetic long task). */
function busy(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) { /* spin */ }
}

afterEach(() => { performance.clearMeasures(); performance.clearMarks(); });

describe('long-task monitor', () => {
  it('timer-gap probe reports a blocked thread with the measures inside it', async () => {
    const warnings: string[] = [];
    const stop = startLongTaskMonitor({ forceProbe: true, warn: m => warnings.push(m) });
    // Let the probe arm, then block for > 50 ms inside a traced section.
    await new Promise(resolve => setTimeout(resolve, 5));
    performance.mark('t.start');
    busy(90);
    performance.mark('t.end');
    performance.measure('packet.test', 't.start', 't.end');
    await new Promise(resolve => setTimeout(resolve, 40));
    stop();
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toMatch(/^\[perf\] long task \d+ ms \(timer gap\)/);
    expect(warnings[0]).toContain('packet.test');
  });

  it('stays quiet on an idle thread', async () => {
    const warn = vi.fn();
    const stop = startLongTaskMonitor({ forceProbe: true, warn });
    await new Promise(resolve => setTimeout(resolve, 60));
    stop();
    expect(warn).not.toHaveBeenCalled();
  });

  it('lists only measures overlapping the window', () => {
    performance.measure('a', { start: 0, duration: 10 });
    performance.measure('b', { start: 100, duration: 30 });
    expect(overlappingMeasures(95, 200)).toEqual(['b 30ms']);
  });
});
