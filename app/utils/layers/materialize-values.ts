/**
 * Values layer → channel rows for target fixtures (preset-layers plan
 * §3.2). Per target fixture and channel of the layer's category:
 * - a type the layer names gets its step values and the shared timing;
 * - a type it does not name gets its default value (one step, no chaser
 *   config, which `restoreChannel` reads as "not playing");
 * - fixtures without a channel of the category are skipped.
 *
 * Snapshot values depend only on (channel index, type), so fixtures with
 * the same category channel layout get identical snapshots and share one
 * row — the grouping `extractCategories` does with `getChannelFingerprint`,
 * without fingerprinting values per fixture.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import type { PresetCategory, PresetCategoryType, PresetChannelSnapshot } from '~/utils/engine/preset-types';
import { isCategoryChannel } from './category-channels';
import type { LayerValues } from './types';

/** Step values per named type (one entry per step, missing steps padded with the last value). */
function valuesByType(values: LayerValues): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const n = values.steps.length;
  for (let i = 0; i < n; i++) {
    for (const type in values.steps[i]!) {
      if (!out.has(type)) out.set(type, new Array<number>(n).fill(Number.NaN));
      out.get(type)![i] = values.steps[i]![type]!;
    }
  }
  // A type absent on some steps keeps the previous step's value (first: next known).
  for (const list of out.values()) {
    let last = list.find(v => !Number.isNaN(v)) ?? 0;
    for (let i = 0; i < n; i++) {
      if (Number.isNaN(list[i]!)) list[i] = last;
      else last = list[i]!;
    }
  }
  return out;
}

/** Chaser config of a named channel: the shared timing plus its step values (deep copy). */
function chaserFor(timing: LayerValues['chaser'], stepValues: number[]): ChannelChaserConfig {
  const cfg: ChannelChaserConfig = {
    ...timing,
    stepValues: [...stepValues],
    stepsCount: stepValues.length,
    activeEditStep: 0,
    stepDuration: { ...timing.stepDuration },
    fadeDuration: { ...timing.fadeDuration },
  };
  if (timing.stepLengths) cfg.stepLengths = [...timing.stepLengths];
  return cfg;
}

/** Snapshots of one fixture's category channels. */
function snapshotsOf(
  f: Fixture,
  category: PresetCategoryType,
  named: ReadonlyMap<string, number[]>,
  timing: LayerValues['chaser'],
): PresetChannelSnapshot[] {
  const out: PresetChannelSnapshot[] = [];
  for (let i = 0; i < f.channels.length; i++) {
    const ch = f.channels[i]!;
    if (!isCategoryChannel(ch, category)) continue;
    const steps = named.get(ch.type);
    if (steps) out.push({ channelIndex: i, channelType: ch.type, stepValues: [...steps], chaserConfig: chaserFor(timing, steps) });
    else out.push({ channelIndex: i, channelType: ch.type, stepValues: [ch.defaultValue ?? 0] });
  }
  return out;
}

/** Layout key of a fixture's category channels (index and type), '' without any. */
function layoutKey(f: Fixture, category: PresetCategoryType): string {
  let key = '';
  for (let i = 0; i < f.channels.length; i++) {
    const ch = f.channels[i]!;
    if (isCategoryChannel(ch, category)) key += `${i}:${ch.type}|`;
  }
  return key;
}

/**
 * Channel rows of a values layer on `targets` (every row with
 * `layer: 'steps'`), one row per category channel layout.
 */
export function materializeValues(
  values: LayerValues,
  category: PresetCategoryType,
  targets: readonly Fixture[],
  label: string,
): PresetCategory[] {
  if (values.steps.length === 0) return [];
  const named = valuesByType(values);
  const rows = new Map<string, PresetCategory>();
  for (const f of targets) {
    const key = layoutKey(f, category);
    if (!key) continue;
    const row = rows.get(key);
    if (row) {
      row.fixtureIds.push(f.id);
      continue;
    }
    rows.set(key, {
      type: category,
      label,
      fixtureIds: [f.id],
      channels: snapshotsOf(f, category, named, values.chaser),
      layer: 'steps',
    });
  }
  return [...rows.values()];
}
