/**
 * Step gradients of a values layer baked into its materialized channel rows
 * (preset-layers plan §3.2).
 *
 * The engine bakes every effect's step gradients into the chasers' step
 * values (`applyEffectGradients`). A materialized values layer applies its
 * channel rows and then its gradient effect row, so the live values end up
 * baked. The composite must hold the same baked values, otherwise the
 * unsaved-changes diff (`extractCategories` against the composite) and
 * `linkUnchangedLayerSlots` would see every gradient step as edited. This
 * file runs the engine's own bake (`gradientChannels` + `bakeGradient` +
 * `writeStep`) on copies of the snapshots, per target fixture, and regroups
 * fixtures with identical baked snapshots into one row.
 *
 * Runs only inside `materializeLayer` (memoized by `resolveActive`), never
 * per frame.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import type { PresetCategory, PresetChannelSnapshot } from '~/utils/engine/preset-types';
import type { Effect } from '~/utils/effects/types';
import { bakeGradient, gradientChannels } from '~/utils/effects/gradient-bake';
import { writeStep } from '~/utils/effects/gradient';
import { viewFaceOrDefault } from '~/utils/views/view-faces';
import { idKey } from './category-channels';

/** Where a live channel sits: fixture key and channel index. */
interface ChannelLocation {
  fixtureKey: string;
  index: number;
}

/** Deep copy of a snapshot (values and chaser config). */
function copySnapshot(s: PresetChannelSnapshot): PresetChannelSnapshot {
  const out: PresetChannelSnapshot = { ...s, stepValues: [...s.stepValues] };
  if (s.chaserConfig) {
    out.chaserConfig = {
      ...s.chaserConfig,
      stepValues: [...s.chaserConfig.stepValues],
      stepDuration: { ...s.chaserConfig.stepDuration },
      fadeDuration: { ...s.chaserConfig.fadeDuration },
    };
    if (s.chaserConfig.stepLengths) out.chaserConfig.stepLengths = [...s.chaserConfig.stepLengths];
  }
  return out;
}

/** Writes a baked value into a snapshot at `step` (same rule as the engine's `writeStep`). */
function writeSnapshot(s: PresetChannelSnapshot, step: number, value: number): void {
  const cfg: ChannelChaserConfig | undefined = s.chaserConfig;
  writeStep({ stepValues: s.stepValues, stepsCount: cfg?.stepsCount ?? s.stepValues.length }, step, value);
  if (cfg) cfg.stepValues = [...s.stepValues];
}

/** Key of a fixture's baked snapshots (index, type and values of every channel). */
function snapshotKey(snaps: readonly PresetChannelSnapshot[]): string {
  let key = '';
  for (const s of snaps) key += `${s.channelIndex}:${s.channelType}=${s.stepValues.join(',')}|`;
  return key;
}

/**
 * `rows` (channel rows of a values layer on `targets`) with the step
 * gradients of `gradientEffect` (world coordinates, `fixtureIds` = the
 * targets) baked in. Rows are regrouped by baked content; every row keeps
 * `layer: 'steps'`. Fixtures no gradient reaches keep their values.
 */
export function bakeLayerGradients(
  rows: readonly PresetCategory[],
  gradientEffect: Effect,
  targets: readonly Fixture[],
): PresetCategory[] {
  const gradients = gradientEffect.gradients ?? [];
  if (gradients.length === 0 || rows.length === 0) return [...rows];

  // Per fixture: its own copy of the row's snapshots, by channel index.
  const perFixture = new Map<string, Map<number, PresetChannelSnapshot>>();
  const template = rows[0]!;
  for (const row of rows) {
    for (const id of row.fixtureIds) {
      const snaps = new Map<number, PresetChannelSnapshot>();
      for (const s of row.channels) snaps.set(s.channelIndex, copySnapshot(s));
      perFixture.set(idKey(id), snaps);
    }
  }

  // Live channels by chaser identity (`gradientChannels` hands those out).
  const where = new Map<object, ChannelLocation>();
  for (const f of targets) {
    f.channels.forEach((ch, index) => where.set(ch.chaserConfig, { fixtureKey: idKey(f.id), index }));
  }

  const members = new Set(targets.map(f => idKey(f.id)));
  for (const g of gradients) {
    const ids = g.fixtureIds.filter(id => members.has(idKey(id)));
    if (ids.length === 0 || g.stops.length === 0) continue;
    const channels = gradientChannels(targets, ids, gradientEffect.category, viewFaceOrDefault(g.view));
    for (const { channel, value } of bakeGradient(g, channels)) {
      const loc = where.get(channel.chaser);
      const snap = loc ? perFixture.get(loc.fixtureKey)?.get(loc.index) : undefined;
      if (snap) writeSnapshot(snap, g.stepIndex, value);
    }
  }

  // Regroup fixtures with identical baked snapshots (target order).
  const grouped = new Map<string, PresetCategory>();
  for (const f of targets) {
    const snaps = perFixture.get(idKey(f.id));
    if (!snaps) continue;
    const channels = [...snaps.values()];
    const key = snapshotKey(channels);
    const row = grouped.get(key);
    if (row) row.fixtureIds.push(f.id);
    else grouped.set(key, { type: template.type, label: template.label, fixtureIds: [f.id], channels, layer: 'steps' });
  }
  return [...grouped.values()];
}
