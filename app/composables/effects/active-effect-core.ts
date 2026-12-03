/**
 * Pure helpers behind `useActiveEffect` (effect-editor plan §2.2, §4.1):
 * the editor-store key of a panel selection, the timeline groups and the
 * focused effect, the element ids per layer (D8 auto-open) and how an edit
 * becomes one set of `SetEffect` changes. No Vue, no stores — unit-tested
 * in `active-effect-core.test.ts`.
 */
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import { CHANNEL_CATEGORIES } from '~/utils/engine/channel-categories';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig, ChannelType } from '~/utils/engine/types';
import type { EditorSelection, LayerElementIds } from '~/utils/effects/editor-state';
import type { EffectChange, EffectEditResolution } from '~/utils/effects/effect-identity';
import type { Effect } from '~/utils/effects/types';

// ── Channels of a category ───────────────────────────────────────────────────

/** Whether a channel belongs to a category (same rule as the panel's channel filter). */
export function inCategory(category: ChannelCategoryKey, type: ChannelType, role?: string): boolean {
  const cat = CHANNEL_CATEGORIES.find(c => c.id === category);
  if (!cat) return false;
  if (cat.id === 'intensity' && role === 'DIMMER') return true;
  if (cat.id === 'color' && role === 'COLOR') return true;
  return cat.types.includes(type);
}

/**
 * Representative chaser of the edited channels: timing, playback and step
 * lengths of the first category channel, the step count of the longest one
 * (the panel always edits all channels together). Null without channels.
 */
export function representativeChaser(fixtures: readonly Fixture[], category: ChannelCategoryKey): ChannelChaserConfig | null {
  let first: ChannelChaserConfig | null = null;
  let maxSteps = 1;
  let maxActive = 0;
  for (const f of fixtures) {
    for (const c of f.channels) {
      if (!inCategory(category, c.type, c.role)) continue;
      first ??= c.chaserConfig;
      maxSteps = Math.max(maxSteps, c.chaserConfig.stepsCount);
      maxActive = Math.max(maxActive, c.chaserConfig.activeEditStep);
    }
  }
  if (!first) return null;
  return {
    ...first,
    stepValues: [...first.stepValues],
    stepsCount: maxSteps,
    activeEditStep: Math.min(maxActive, maxSteps - 1),
  };
}

// ── Editor-store key, groups and element ids ─────────────────────────────────

/**
 * Key of the panel session in the editor store: the category and the
 * selected fixtures. Stable while the selection stays, no matter how many
 * effects it touches or which of them get split, created or deleted.
 */
export function panelSelectionKey(category: ChannelCategoryKey, fixtureIds: readonly (string | number)[]): string {
  const ids = [...new Set(fixtureIds.map(String))].sort();
  return `sel:${category}:${ids.join(',')}`;
}

/** The effects of the motion and texture layer a selection touches (the timeline groups). */
export interface LayerGroups {
  motion: Effect[];
  texture: Effect[];
}

/**
 * The effect focused by the timeline selection: the group of the selected
 * motion segment / texture. Null for steps, no selection or an unknown id.
 */
export function focusedEffect(groups: LayerGroups, selection: EditorSelection | null): Effect | null {
  if (!selection || selection.layer === 'steps') return null;
  const layer = selection.layer;
  return groups[layer].find(e => e[layer].items.some(it => it.id === selection.id)) ?? null;
}

/** Element ids per layer over every group; steps are their indices as strings (from `stepsCount`). */
export function layerElementIds(groups: LayerGroups | null, steps: Pick<ChannelChaserConfig, 'stepsCount'> | null): LayerElementIds {
  const count = Math.max(1, steps?.stepsCount ?? 1);
  return {
    steps: Array.from({ length: count }, (_, i) => String(i)),
    motion: groups ? groups.motion.flatMap(e => e.motion.items.map(s => s.id)) : [],
    texture: groups ? groups.texture.flatMap(e => e.texture.items.map(t => t.id)) : [],
  };
}

/** Value equality of two id sets (the watcher only reports real changes). */
export function sameElementIds(a: LayerElementIds, b: LayerElementIds): boolean {
  return (['steps', 'motion', 'texture'] as const).every(l => a[l].length === b[l].length && a[l].every((id, i) => id === b[l][i]));
}

// ── Edits ────────────────────────────────────────────────────────────────────

/** Deep value equality of two effects (plain JSON). */
export function sameEffect(a: Effect | null, b: Effect | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Turns a resolution (`resolveEffectForEdit`) plus the edited effect into the
 * changes of one undo step: the structural changes with the edited effect as
 * the final `after` of its entry, or one extra entry when the edit happens
 * on an existing effect (`exact`). Returns [] when nothing changed.
 */
export function editChanges(resolution: Pick<EffectEditResolution, 'changes' | 'effect'>, edited: Effect): EffectChange[] {
  const id = resolution.effect.id;
  const structural = resolution.changes;
  const own = structural.find(c => c.effectId === id);
  if (own) return structural.map(c => (c.effectId === id ? { ...c, after: edited } : c));
  if (sameEffect(resolution.effect, edited)) return [...structural];
  return [...structural, { effectId: id, before: resolution.effect, after: edited }];
}
