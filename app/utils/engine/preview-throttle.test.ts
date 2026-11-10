/**
 * Preview pacing (ADR 0005 D3): one preview in flight at a time (ack-driven),
 * capped at ~60 Hz, latest frame wins, and a lost ack cannot stop previews.
 */
import { describe, expect, it } from 'vitest';
import { PREVIEW_MIN_INTERVAL_MS, PREVIEW_STALE_AFTER_MS, PreviewThrottle } from './preview-throttle';

/** Simulates frames every `stepMs` from 0 to `untilMs`; returns the frame times that became previews. */
function run(t: PreviewThrottle, stepMs: number, untilMs: number, ackAfterMs: number | null): number[] {
  const posted: number[] = [];
  let ackAt: number | null = null;
  for (let now = 0; now <= untilMs; now += stepMs) {
    if (ackAt !== null && now >= ackAt) { t.ack(); ackAt = null; }
    if (t.due(now)) {
      t.posted(now);
      posted.push(now);
      if (ackAfterMs !== null) ackAt = now + ackAfterMs;
    }
  }
  return posted;
}

describe('PreviewThrottle', () => {
  it('posts every frame of a 16 ms engine while the main thread keeps up', () => {
    const posted = run(new PreviewThrottle(), 16, 160, 1);
    expect(posted).toEqual([0, 16, 32, 48, 64, 80, 96, 112, 128, 144, 160]);
  });

  it('tolerates timer jitter of the 16 ms tick', () => {
    const t = new PreviewThrottle();
    const times = [0, 13, 31, 44, 63, 76, 95];
    const posted = times.filter((now) => {
      const ok = t.due(now);
      if (ok) { t.posted(now); t.ack(); }
      return ok;
    });
    expect(posted).toEqual(times);
  });

  it('caps faster engines', () => {
    // 4 ms frames (250 Hz): at most one preview per PREVIEW_MIN_INTERVAL_MS.
    const posted = run(new PreviewThrottle(), 4, 100, 0);
    for (let i = 1; i < posted.length; i++) expect(posted[i]! - posted[i - 1]!).toBeGreaterThanOrEqual(PREVIEW_MIN_INTERVAL_MS);
    expect(posted.length).toBeLessThanOrEqual(Math.floor(100 / PREVIEW_MIN_INTERVAL_MS) + 1);
  });

  it('drops previews while the main thread is busy and posts the latest frame after the ack', () => {
    const t = new PreviewThrottle();
    expect(t.due(0)).toBe(true);
    t.posted(0);
    // Main thread blocked for 500 ms: no preview queues up, the frames are skipped.
    for (let now = 16; now < 500; now += 16) expect(t.due(now)).toBe(false);
    expect(t.skippedSinceLastPost).toBe(31);
    t.ack();
    // The first frame after the ack (the latest) goes out, once.
    expect(t.due(512)).toBe(true);
    t.posted(512);
    expect(t.skippedSinceLastPost).toBe(0);
    expect(t.due(528)).toBe(false);
  });

  it('reports while it waits for an ack (the worker keeps the newest frame meanwhile)', () => {
    const t = new PreviewThrottle();
    expect(t.awaitingAck).toBe(false);
    t.posted(0);
    expect(t.awaitingAck).toBe(true);
    expect(t.due(16)).toBe(false);
    t.ack();
    expect(t.awaitingAck).toBe(false);
    // Ack after the skipped tick: the kept frame may go out right away.
    expect(t.due(20)).toBe(true);
  });

  it('treats a preview unacknowledged for too long as lost', () => {
    const t = new PreviewThrottle();
    t.posted(0);
    expect(t.due(PREVIEW_STALE_AFTER_MS - 1)).toBe(false);
    expect(t.due(PREVIEW_STALE_AFTER_MS)).toBe(true);
  });

  it('starts over after a reset', () => {
    const t = new PreviewThrottle({ minIntervalMs: 10, staleAfterMs: 100 });
    t.posted(0);
    t.reset();
    expect(t.due(1)).toBe(true);
  });
});
