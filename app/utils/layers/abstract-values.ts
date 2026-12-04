/**
 * Values layer from programmer rows (preset-layers plan §4.2, L7): one
 * value set per step and channel type for all source fixtures.
 *
 * Per source fixture, every channel of the category is read: from the row's
 * snapshot when the row has one for that channel, else from the live
 * channel (an unchanged channel in an "unsaved changes" diff holds the
 * value of the active preset, an unprogrammed one its default). Without
 * the live fixture only the snapshots count.
 *
 * Rules:
 * - A one-step channel is static and fits any timing; its value is
 *   repeated on every step (the engine pads with the last value too).
 * - All multi-step channels must share one timing (step count, durations,
 *   step lengths, playback, cycle, playing state), else `values-differ`.
 * - All channels of one type (several fixtures, several heads) must have
 *   the same value on every step, else `values-differ`. Steps a gradient
 *   covers are skipped for the types its stops carry (the gradient bakes
 *   different values per head on purpose).
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import type { PresetCategory, PresetCategoryType, PresetChannelSnapshot } from '~/utils/engine/preset-types';
import type { StepGradient, StopValues } from '~/utils/effects/types';
import { idKey, isCategoryChannel } from './category-channels';
import { sameTiming, timingOf } from './chaser-timing';
import type { LayerFixtureId, LayerValues } from './types';

// ── Types ────────────────────────────────────────────────────────────────────

/** One channel's programmed steps, read from a snapshot or a live channel. */
interface ValueSource {
  type: string;
  values: readonly number[];
  /** Step count (≥ 1). */
  count: number;
  cfg?: ChannelChaserConfig;
}

/** Result of `abstractValues`. */
export type AbstractValuesResult =
  | { ok: true; values: Omit<LayerValues, 'gradients'>; fixtureIds: LayerFixtureId[] }
  | { ok: false; reason: 'empty' | 'values-differ' };

// ── Reading ──────────────────────────────────────────────────────────────────

/** Value of step `i`, padded with the last value. */
function stepAt(values: readonly number[], i: number): number {
  return values.length === 0 ? 0 : values[Math.min(i, values.length - 1)]!;
}

/** Source of a snapshot. */
function fromSnapshot(s: PresetChannelSnapshot): ValueSource {
  const count = Math.max(1, s.chaserConfig?.stepsCount ?? s.stepValues.length);
  return { type: s.channelType, values: s.stepValues, count, cfg: s.chaserConfig };
}

/** Reads the category channels of one fixture into `out`. */
function readFixture(
  f: Fixture | undefined,
  snaps: readonly PresetChannelSnapshot[],
  category: PresetCategoryType,
  out: ValueSource[],
): void {
  if (!f) {
    for (const s of snaps) out.push(fromSnapshot(s));
    return;
  }
  // Snapshots by channel index (only those that still match the channel type).
  const byIndex: (PresetChannelSnapshot | undefined)[] = [];
  for (const s of snaps) byIndex[s.channelIndex] = s;
  for (let i = 0; i < f.channels.length; i++) {
    const ch = f.channels[i]!;
    if (!isCategoryChannel(ch, category)) continue;
    const s = byIndex[i];
    if (s && s.channelType === ch.type) out.push(fromSnapshot(s));
    else {
      const cfg = ch.chaserConfig;
      out.push({ type: ch.type, values: cfg.stepValues, count: Math.max(1, cfg.stepsCount), cfg });
    }
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Values of the category over the fixtures of `channelRows` and
 * `gradientFixtureIds` (see the file header). `gradients` are the step
 * gradients of the category; they only relax the comparison here.
 */
export function abstractValues(
  category: PresetCategoryType,
  channelRows: readonly PresetCategory[],
  gradientFixtureIds: readonly LayerFixtureId[],
  gradients: readonly StepGradient[],
  byId: ReadonlyMap<string, Fixture>,
): AbstractValuesResult {
  // Snapshots per fixture, fixtures in row order.
  const snapsOf = new Map<string, PresetChannelSnapshot[]>();
  const order: LayerFixtureId[] = [];
  const addFixture = (id: LayerFixtureId, snaps: readonly PresetChannelSnapshot[]) => {
    const k = idKey(id);
    const list = snapsOf.get(k);
    if (list) {
      for (const s of snaps) list.push(s);
      return;
    }
    snapsOf.set(k, [...snaps]);
    order.push(id);
  };
  for (const row of channelRows) for (const id of row.fixtureIds) addFixture(id, row.channels);
  for (const id of gradientFixtureIds) addFixture(id, []);

  // Read every channel; the fixtures that contribute are the layer's sources.
  const sources: ValueSource[] = [];
  const fixtureIds: LayerFixtureId[] = [];
  for (const id of order) {
    const before = sources.length;
    readFixture(byId.get(idKey(id)), snapsOf.get(idKey(id))!, category, sources);
    if (sources.length > before) fixtureIds.push(id);
  }
  if (sources.length === 0) return { ok: false, reason: 'empty' };

  // Shared timing: the first multi-step channel; every other one must match.
  let ref: ValueSource | undefined;
  for (const s of sources) {
    if (s.count <= 1) continue;
    if (!ref) ref = s;
    else if (s.count !== ref.count || (s.cfg && ref.cfg && !sameTiming(s.cfg, ref.cfg))) {
      return { ok: false, reason: 'values-differ' };
    }
  }
  const count = ref?.count ?? 1;

  // Step × type pairs a gradient covers are not compared.
  const covered = new Map<number, Set<string>>();
  for (const g of gradients) {
    let set = covered.get(g.stepIndex);
    if (!set) covered.set(g.stepIndex, (set = new Set()));
    for (const stop of g.stops) for (const type in stop.values) set.add(type);
  }

  // One value list per type; every further channel of the type must match.
  const byType = new Map<string, readonly number[]>();
  for (const s of sources) {
    const first = byType.get(s.type);
    if (!first) {
      byType.set(s.type, s.values);
      continue;
    }
    for (let i = 0; i < count; i++) {
      if (covered.get(i)?.has(s.type)) continue;
      if (stepAt(first, i) !== stepAt(s.values, i)) return { ok: false, reason: 'values-differ' };
    }
  }

  const steps: StopValues[] = [];
  for (let i = 0; i < count; i++) {
    const step: StopValues = {};
    for (const [type, values] of byType) step[type] = stepAt(values, i);
    steps.push(step);
  }
  return { ok: true, values: { steps, chaser: timingOf(ref?.cfg ?? sources[0]!.cfg, count) }, fixtureIds };
}
