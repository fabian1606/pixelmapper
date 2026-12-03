// @vitest-environment node
/**
 * rAF-free dispatch scheduling (ADR 0005 D8): microtask coalescing of packet
 * dispatch and the leading + trailing flush throttle.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFlushThrottle, createMicrotaskCoalescer } from './dispatch-scheduling';

describe('createMicrotaskCoalescer', () => {
  it('runs once per task, after the synchronous code, before the next task', async () => {
    const log: string[] = [];
    const { schedule } = createMicrotaskCoalescer(() => log.push('job'));
    schedule();
    schedule();
    log.push('sync');
    schedule();
    const nextTask = new Promise<void>(resolve => setTimeout(() => { log.push('task'); resolve(); }, 0));
    await nextTask;
    expect(log).toEqual(['sync', 'job', 'task']);
  });

  it('queues another run when scheduled from inside the job', async () => {
    let runs = 0;
    const c = createMicrotaskCoalescer(() => { if (++runs === 1) c.schedule(); });
    c.schedule();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(runs).toBe(2);
  });

  it('keeps working after a throwing job', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let runs = 0;
    const { schedule } = createMicrotaskCoalescer(() => { runs++; throw new Error('boom'); });
    schedule();
    await Promise.resolve();
    schedule();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(runs).toBe(2);
    error.mockRestore();
  });
});

describe('createFlushThrottle', () => {
  let t = 0;
  beforeEach(() => { vi.useFakeTimers(); t = 1000; });
  afterEach(() => { vi.useRealTimers(); });

  it('runs the first call immediately and coalesces the rest into one trailing run', () => {
    const fn = vi.fn();
    const flush = createFlushThrottle(fn, { now: () => t });
    flush();
    expect(fn).toHaveBeenCalledTimes(1);
    t += 4; flush();
    t += 4; flush();
    expect(fn).toHaveBeenCalledTimes(1);
    // Timer armed at +4 ms for the rest of the window (12 ms).
    t += 12; vi.advanceTimersByTime(12);
    expect(fn).toHaveBeenCalledTimes(2);
    // Nothing pending → no further run.
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('runs at once when the window is over even if the timer is late', () => {
    const fn = vi.fn();
    const flush = createFlushThrottle(fn, { now: () => t });
    flush();
    t += 5; flush(); // pending, timer armed for 11 ms
    // Timer throttled (hidden window): clock moves on, timer has not fired.
    t += 200; flush();
    expect(fn).toHaveBeenCalledTimes(2);
    // The late timer finds nothing pending.
    vi.advanceTimersByTime(50);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('never needs requestAnimationFrame', () => {
    const raf = vi.fn();
    vi.stubGlobal('requestAnimationFrame', raf);
    const fn = vi.fn();
    const flush = createFlushThrottle(fn, { now: () => t });
    flush(); t += 1; flush();
    t += 20; vi.advanceTimersByTime(20);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(raf).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
