/**
 * Shared step / fade timing objects of loaded channels.
 *
 * A 1M-channel project of pixels holds two `SpeedConfig` objects per
 * channel (`stepDuration`, `fadeDuration`), nearly all with the same four
 * values. Every writer replaces these objects (`{ ...cfg, beatValue }`,
 * see `step-edits.ts`, `use-chaser-steps.ts`, `preset-apply.ts`), none
 * mutates one in place, so channels with equal timings can share one
 * frozen object (~110 MB less heap at 333k pixels). Only plain objects with
 * exactly the keys `mode, timeMs, beatValue, beatOffset` in that order are
 * shared (key order is kept, so JSON of a config is unchanged); anything
 * else stays the channel's own object.
 */
import type { ChannelChaserConfig } from './types';

/** Speed config fields in the order shared objects keep. */
type Timing = { mode: string; timeMs: number; beatValue: number; beatOffset: number };

/** Shared timing objects by their values (bounded: distinct timings are few). */
const shared = new Map<string, Readonly<Timing>>();

/** Upper bound of distinct shared timings (beyond it new ones stay unshared). */
const MAX_SHARED = 4096;

/** True for a number that prints and compares as itself (no -0, no NaN). */
function plainNumber(v: unknown): v is number {
  return typeof v === 'number' && v === v && !Object.is(v, -0);
}

/** The shared object equal to `t`, or `t` itself when it cannot be shared. */
export function sharedTiming<T>(t: T): T {
  if (!t || typeof t !== 'object' || Object.getPrototypeOf(t) !== Object.prototype) return t;
  const keys = Object.keys(t);
  if (keys.length !== 4 || keys[0] !== 'mode' || keys[1] !== 'timeMs' || keys[2] !== 'beatValue' || keys[3] !== 'beatOffset') return t;
  const o = t as unknown as Timing;
  if (typeof o.mode !== 'string' || !plainNumber(o.timeMs) || !plainNumber(o.beatValue) || !plainNumber(o.beatOffset)) return t;
  const key = `${o.mode}\u0000${o.timeMs}\u0000${o.beatValue}\u0000${o.beatOffset}`;
  let hit = shared.get(key);
  if (!hit) {
    if (shared.size >= MAX_SHARED) return t;
    hit = Object.freeze({ mode: o.mode, timeMs: o.timeMs, beatValue: o.beatValue, beatOffset: o.beatOffset });
    shared.set(key, hit);
  }
  return hit as unknown as T;
}

/** Replaces the timings of a freshly parsed chaser config by shared ones (in place). */
export function shareChaserTimings(cfg: ChannelChaserConfig | undefined): void {
  if (!cfg) return;
  if (cfg.stepDuration) cfg.stepDuration = sharedTiming(cfg.stepDuration);
  if (cfg.fadeDuration) cfg.fadeDuration = sharedTiming(cfg.fadeDuration);
}
