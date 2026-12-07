/**
 * Grouping of channels with equal chaser configs for the channels packet
 * (0x15). Two configs belong to one group when every encoded field is equal
 * (the former string key `chaserKey`: steps, playing, active step, both
 * speeds, playback, cycle, step lengths and the first `stepsCount` values).
 *
 * At 1M channels the string keys cost seconds, so grouping now runs on
 * numbers: the same config object joins its group at once (shared configs),
 * other configs are bucketed by a 32-bit hash of their fields and compared
 * field by field. Groups and their DMX indices keep first-seen order, so
 * the packet is byte-identical to the string-key version.
 */
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';

/** Max step lengths that take part in the key (the u8 length count). */
const MAX_LENGTHS = 255;
/** Shared stand-in for absent step lengths (no allocation per call). */
const NO_LENGTHS: readonly number[] = [];

// ── Hashing ─────────────────────────────────────

/** Scratch views to hash the bits of a double. */
const F64 = new Float64Array(1);
const U32 = new Uint32Array(F64.buffer);

/** Mixes one 32-bit word into the hash (multiply + xor-shift, so high-bit differences reach the low bits). */
function mix(h: number, word: number): number {
  h = Math.imul(h ^ word, 0x9e3779b1);
  return h ^ (h >>> 15);
}

/** Mixes a value; numbers by their bits (−0 = 0, every NaN alike), others by text. */
function mixValue(h: number, v: unknown): number {
  if (typeof v === 'number') {
    if (v !== v) return mix(h, 0x7ff80000);
    F64[0] = v === 0 ? 0 : v;
    return mix(mix(h, U32[0]!), U32[1]!);
  }
  const s = v == null ? '' : String(v);
  for (let i = 0; i < s.length; i++) h = mix(h, s.charCodeAt(i));
  return mix(h, 0x2c);
}

/** Mixes a speed config. */
function mixSpeed(h: number, s: SpeedConfig): number {
  return mixValue(mixValue(mixValue(mixValue(h, s.mode), s.timeMs), s.beatValue), s.beatOffset);
}

/** Hash over every field of the grouping key (30 bits: a V8 small integer, cheap as a `Map` key). */
function chaserHash(c: ChannelChaserConfig): number {
  let h = 0x811c9dc5;
  h = mixValue(h, c.stepsCount);
  h = mix(h, c.isPlaying ? 1 : 0);
  h = mixValue(h, c.activeEditStep);
  h = mixSpeed(h, c.stepDuration);
  h = mixSpeed(h, c.fadeDuration);
  h = mixValue(h, c.playback ?? 'loop');
  h = mixValue(h, c.cycle ?? 0);
  const lengths = c.stepLengths ?? NO_LENGTHS;
  const nl = Math.min(lengths.length, MAX_LENGTHS);
  h = mix(h, nl);
  for (let i = 0; i < nl; i++) h = mixValue(h, lengths[i]);
  const nv = valueCount(c);
  h = mix(h, nv);
  for (let i = 0; i < nv; i++) h = mixValue(h, c.stepValues[i]);
  return h & 0x3fffffff;
}

// ── Equality ────────────────────────────────────

/**
 * Length of `array.slice(0, end)` for an array of length `length` (the
 * `Array.prototype.slice` rules: NaN → 0, fractions truncate, negative
 * counts from the end).
 */
export function sliceLength(length: number, end: number): number {
  const e = Math.trunc(end) || 0;
  return e < 0 ? Math.max(length + e, 0) : Math.min(e, length);
}

/** Number of step values in the key (`stepValues.slice(0, stepsCount)`). */
function valueCount(c: ChannelChaserConfig): number {
  return sliceLength(c.stepValues.length, c.stepsCount);
}

/** Equal as key text: same number (NaN = NaN, −0 = 0) or same string form. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return a !== a && b !== b;
  return (a == null ? '' : String(a)) === (b == null ? '' : String(b));
}

/** Equal speed configs. */
function sameSpeed(a: SpeedConfig, b: SpeedConfig): boolean {
  return a === b || (same(a.mode, b.mode) && same(a.timeMs, b.timeMs) && same(a.beatValue, b.beatValue) && same(a.beatOffset, b.beatOffset));
}

/** True when two configs share every key field (`chaserKey(a) === chaserKey(b)`). */
export function sameChaser(a: ChannelChaserConfig, b: ChannelChaserConfig): boolean {
  if (a === b) return true;
  if (!same(a.stepsCount, b.stepsCount) || !!a.isPlaying !== !!b.isPlaying) return false;
  if (!same(a.activeEditStep, b.activeEditStep) || !sameSpeed(a.stepDuration, b.stepDuration) || !sameSpeed(a.fadeDuration, b.fadeDuration)) return false;
  if (!same(a.playback ?? 'loop', b.playback ?? 'loop') || !same(a.cycle ?? 0, b.cycle ?? 0)) return false;
  const la = a.stepLengths ?? NO_LENGTHS, lb = b.stepLengths ?? NO_LENGTHS;
  const nl = Math.min(la.length, MAX_LENGTHS);
  if (nl !== Math.min(lb.length, MAX_LENGTHS)) return false;
  for (let i = 0; i < nl; i++) if (!same(la[i], lb[i])) return false;
  const nv = valueCount(a);
  if (nv !== valueCount(b)) return false;
  for (let i = 0; i < nv; i++) if (!same(a.stepValues[i], b.stepValues[i])) return false;
  return true;
}

// ── Grouping ────────────────────────────────────

/** Groups of equal chasers with their DMX indices (see `ChaserGrouper.finish`). */
export interface ChaserGroups {
  /** First config of every group, in first-seen order (the one that is encoded). */
  chasers: ChannelChaserConfig[];
  /** DMX indices of all channels, grouped: group g owns `indices[offsets[g] … offsets[g + 1])`. */
  indices: Uint32Array;
  /** Group start offsets into `indices` (length = groups + 1). */
  offsets: Uint32Array;
}

/**
 * Collects groups of equal chasers without per-group allocations: call
 * `add` per channel in packet order, then `finish` (groups in first-seen
 * order, indices of a group in channel order).
 */
export class ChaserGrouper {
  private chasers: ChannelChaserConfig[] = [];
  /** Group of every added channel, and its DMX index. */
  private groupOf: Uint32Array;
  private dmx: Uint32Array;
  private n = 0;
  /** First group per key hash; collisions chain through `nextInBucket`. */
  private byHash = new Map<number, number>();
  private nextInBucket: number[] = [];
  /** Identity fast path: consecutive channels sharing one config object. */
  private lastConfig: ChannelChaserConfig | null = null;
  private lastGroup = 0;

  /** `capacity` = number of channels that will be added (grows if exceeded). */
  constructor(capacity: number) {
    this.groupOf = new Uint32Array(Math.max(16, capacity));
    this.dmx = new Uint32Array(Math.max(16, capacity));
  }

  /** Adds the channel at `dmxIndex` with chaser `c`. */
  add(c: ChannelChaserConfig, dmxIndex: number): void {
    if (c !== this.lastConfig) {
      this.lastConfig = c;
      this.lastGroup = this.find(c);
    }
    if (this.n === this.groupOf.length) this.grow();
    this.groupOf[this.n] = this.lastGroup;
    this.dmx[this.n] = dmxIndex;
    this.n++;
  }

  /** The groups (indices sorted by group, stable). */
  finish(): ChaserGroups {
    const groups = this.chasers.length;
    const offsets = new Uint32Array(groups + 1);
    for (let i = 0; i < this.n; i++) offsets[this.groupOf[i]! + 1]!++;
    for (let g = 0; g < groups; g++) offsets[g + 1]! += offsets[g]!;
    const cursor = offsets.slice(0, groups);
    const indices = new Uint32Array(this.n);
    for (let i = 0; i < this.n; i++) indices[cursor[this.groupOf[i]!]!++] = this.dmx[i]!;
    return { chasers: this.chasers, indices, offsets };
  }

  /** Group id of `c` by value (a new group when unseen). */
  private find(c: ChannelChaserConfig): number {
    const h = chaserHash(c);
    const first = this.byHash.get(h);
    let last = -1;
    for (let g = first ?? -1; g >= 0; g = this.nextInBucket[g]!) {
      if (sameChaser(this.chasers[g]!, c)) return g;
      last = g;
    }
    const id = this.chasers.push(c) - 1;
    this.nextInBucket.push(-1);
    if (last < 0) this.byHash.set(h, id);
    else this.nextInBucket[last] = id;
    return id;
  }

  /** Doubles the per-channel arrays. */
  private grow(): void {
    const groupOf = new Uint32Array(this.groupOf.length * 2);
    groupOf.set(this.groupOf);
    const dmx = new Uint32Array(this.dmx.length * 2);
    dmx.set(this.dmx);
    this.groupOf = groupOf;
    this.dmx = dmx;
  }
}
