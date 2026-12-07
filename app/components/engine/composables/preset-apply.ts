import type { Fixture } from '~/utils/engine/core/fixture';
import type { Channel } from '~/utils/engine/core/channel';
import type { ModifierInstance } from '~/utils/engine/types';
import type { Preset, PresetChannelSnapshot } from '~/utils/engine/preset-types';
import type { Effect } from '~/utils/effects/types';
import { cloneModifier, newModifierId } from '~/utils/engine/modifiers';
import { getManifest } from '~/utils/plugins/plugin-store';
import type { RGB } from '~/utils/live/color-utils';
import { recolorPreset } from '~/utils/live/preset-recolor';
import { getCategoryType } from './preset-helpers';
import { applyPresetEffects, releasePresetFixtures } from './preset-effects';

// ─── Reset ────────────────────────────────────────────────────────────────────

/**
 * Resets one channel's steps to its default value: one step, not playing,
 * no per-step lengths, default playback and no common cycle.
 */
function resetChannel(ch: Channel): void {
  ch.chaserConfig.stepValues = [ch.defaultValue];
  ch.chaserConfig.stepsCount = 1;
  ch.chaserConfig.activeEditStep = 0;
  ch.chaserConfig.isPlaying = false;
  delete ch.chaserConfig.stepLengths;
  delete ch.chaserConfig.playback;
  delete ch.chaserConfig.cycle;
}

/** Resets all channels on the given fixtures back to their default values. */
export function resetFixtureChannels(fixtures: Fixture[]): void {
  for (const fixture of fixtures) {
    for (const ch of fixture.channels) resetChannel(ch);
  }
}

/**
 * Writes a channel snapshot back onto a live channel, including the
 * effect-editor chaser fields (`stepLengths`, `playback`, `cycle`); fields
 * absent in the snapshot are cleared.
 */
function restoreChannel(ch: Channel, snap: PresetChannelSnapshot): void {
  const cfg = snap.chaserConfig;
  ch.chaserConfig.stepValues = [...snap.stepValues];
  ch.chaserConfig.stepsCount = cfg?.stepsCount ?? snap.stepValues.length;
  ch.chaserConfig.activeEditStep = cfg?.activeEditStep ?? 0;
  ch.chaserConfig.isPlaying = cfg?.isPlaying ?? false;
  if (cfg?.stepDuration) ch.chaserConfig.stepDuration = { ...cfg.stepDuration };
  if (cfg?.fadeDuration) ch.chaserConfig.fadeDuration = { ...cfg.fadeDuration };
  if (cfg?.stepLengths) ch.chaserConfig.stepLengths = [...cfg.stepLengths];
  else delete ch.chaserConfig.stepLengths;
  if (cfg?.playback) ch.chaserConfig.playback = cfg.playback;
  else delete ch.chaserConfig.playback;
  if (cfg?.cycle !== undefined) ch.chaserConfig.cycle = cfg.cycle;
  else delete ch.chaserConfig.cycle;
}

// ─── Modifier reconstruction (pinned modifiers) ───────────────────────────────

/**
 * Recreates a live modifier from a pinned snapshot (deep copy). Presets no
 * longer hold modifiers; kept for the pinned-modifiers store. It
 * keeps the snapshot's id (so the preset diff matches it to its saved
 * counterpart) unless the snapshot has none or the id is in `takenIds`
 * (already used by a live instance): then it gets a fresh id, so two live
 * instances never share one. Returns null for unknown plugins.
 */
export function reconstructEffect(snap: ModifierInstance, takenIds?: ReadonlySet<string>): ModifierInstance | null {
  if (!snap?.plugin || !getManifest(snap.plugin)) return null;
  const m = cloneModifier(snap);
  if (!m.id || takenIds?.has(m.id)) m.id = newModifierId();
  m.targetFixtureIds = [...(snap.targetFixtureIds ?? [])];
  return m;
}

// ─── Internal apply helpers ───────────────────────────────────────────────────

/** Writes the preset's channel snapshots onto its fixtures (type-checked per channel). */
function restorePresetChannels(preset: Preset, fixtures: Fixture[]): void {
  const fixtureMap = new Map<string | number, Fixture>(fixtures.map((f) => [f.id, f]));
  for (const category of preset.categories) {
    for (const fixtureId of category.fixtureIds) {
      const fixture = fixtureMap.get(fixtureId);
      if (!fixture) continue;
      for (const snap of category.channels) {
        const ch = fixture.channels[snap.channelIndex];
        if (!ch || ch.type !== snap.channelType) continue;
        restoreChannel(ch, snap);
      }
    }
  }
}

/**
 * Resets every channel of the preset's fixtures whose type belongs to a row's
 * category. Rows of a motion or texture layer (`layer` set, not `'steps'`)
 * own no channel values and reset nothing (preset-layers plan L6); rows
 * without `layer` and values-layer rows reset as before.
 */
function resetPresetChannels(preset: Preset, fixtures: Fixture[]): void {
  const fixtureMap = new Map<string | number, Fixture>(fixtures.map((f) => [f.id, f]));
  for (const category of preset.categories) {
    if (category.layer && category.layer !== 'steps') continue;
    for (const fixtureId of category.fixtureIds) {
      const fixture = fixtureMap.get(fixtureId);
      if (!fixture) continue;
      // Every channel of the category, not just the stored snapshots, so no
      // stale steps of an earlier look survive.
      for (const ch of fixture.channels) {
        if (getCategoryType(ch.type) === category.type) resetChannel(ch);
      }
    }
  }
}

/**
 * Applies (or reverts, `rgb = null`) a live color override to the preset's
 * fixtures. See `recolorPreset` for the color model. No state is stored here —
 * the override is a fixture-state mutation (tracked for display/Step back in
 * `color-override-ops.ts`); any preset (re-)activation reloads the snapshot.
 * Returns the fixtures it wrote (engine sync hint).
 */
export function applyRGBOverride(preset: Preset, fixtures: Fixture[], rgb: RGB | null): Set<Fixture> {
  return recolorPreset(preset, fixtures, rgb);
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Applies a preset. Mutates the fixtures' channels (resets the preset's
 * fixture/category pairs, then restores the channel snapshots) and returns
 * the next effect list: the preset's fixtures are taken out of their effects
 * in the preset's categories and every effect snapshot is added with its
 * row's fixtures (see `applyPresetEffects`). `effects` is not mutated; the
 * caller writes the result (`engineStore.setEffects`).
 */
export function applyPreset(preset: Preset, fixtures: Fixture[], effects: readonly Effect[]): Effect[] {
  resetPresetChannels(preset, fixtures);
  restorePresetChannels(preset, fixtures);
  return applyPresetEffects(preset, effects);
}

/**
 * Stops a preset: reverts the preset's fixture/category channels to default
 * and returns the next effect list without the preset's fixtures in the
 * preset's categories. `effects` is not mutated.
 */
export function stopPreset(preset: Preset, fixtures: Fixture[], effects: readonly Effect[]): Effect[] {
  resetPresetChannels(preset, fixtures);
  return releasePresetFixtures(preset, effects);
}
