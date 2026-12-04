/**
 * Layer slots and assignments (preset-layers plan §2.3, L4, L5).
 *
 * A layer preset fills one slot `(layer, category)` on the fixtures it is
 * assigned to. A fixture has at most one source per slot: assigning a layer
 * takes the fixtures out of older assignments of the same slot. All
 * functions are pure and return new arrays; assignments that do not change
 * keep their object identity.
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset, PresetCategoryType } from '~/utils/engine/preset-types';
import { fixtureHasCategory, idKey } from './category-channels';
import { resolvedPresetMap, resolveLayerPreset } from './resolve';
import type { LayerAssignment, LayerFixtureId, LayerSlot } from './types';

// ── Slots ────────────────────────────────────────────────────────────────────

/** True for a layer preset (plan L3: a `Preset` with `layer` set). */
export function isLayerPreset(p: Preset): boolean {
  return !!p.layer;
}

/**
 * The slots a layer preset fills, one per part (category) of its content;
 * empty for ordinary presets or a layer without content. Pass a resolved
 * preset (`resolve.ts`): a layer variant has no own `content`, and old
 * single-category content is normalized there.
 */
export function layerSlotsOf(p: Preset): LayerSlot[] {
  const content = p.content;
  if (!p.layer || !content || !Array.isArray(content.parts)) return [];
  return content.parts.map(part => ({ layer: p.layer!, category: part.category }));
}

/** Categories of a (resolved) layer preset, in part order. */
export function layerCategoriesOf(p: Preset): PresetCategoryType[] {
  return layerSlotsOf(p).map(s => s.category);
}

/** True when the (resolved) layer preset has a part for `slot`. */
export function fillsSlot(p: Preset, slot: LayerSlot): boolean {
  return layerSlotsOf(p).some(s => sameSlot(s, slot));
}

/** True when two slots are the same. */
function sameSlot(a: LayerSlot, b: LayerSlot): boolean {
  return a.layer === b.layer && a.category === b.category;
}

/** Key of a slot (`category:layer`). */
function keyOf(slot: LayerSlot): string {
  return `${slot.category}:${slot.layer}`;
}

// ── Assignments ──────────────────────────────────────────────────────────────

/** Unique ids in order (by id key). */
function uniqueIds(ids: readonly LayerFixtureId[]): LayerFixtureId[] {
  const seen = new Set<string>();
  const out: LayerFixtureId[] = [];
  for (const id of ids) {
    const k = idKey(id);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(id);
  }
  return out;
}

/** `a` without the ids in `gone`; the same object when nothing is removed. */
function without(a: LayerAssignment, gone: ReadonlySet<string>): LayerAssignment {
  if (!a.fixtureIds.some(id => gone.has(idKey(id)))) return a;
  return { presetId: a.presetId, fixtureIds: a.fixtureIds.filter(id => !gone.has(idKey(id))) };
}

/**
 * Adds the layer on `fixtureIds`. Rule L5 holds per slot:
 * - an older assignment that shares no slot with the layer stays;
 * - one whose slots the layer all fills loses these fixtures (dropped when
 *   left empty) — for single-category layers this is the only case;
 * - one that shares only some slots (a multi-category layer) keeps its
 *   fixtures: it still supplies its other slots there. The composite merges
 *   assignments in list order, the later one winning per slot
 *   (`resolveActive`), so the layer's fixtures are placed after it: merged
 *   into the layer's existing assignment when that already comes later,
 *   else as a new assignment at the end (the fixtures leave the earlier one).
 * Assignments of unknown presets are kept untouched. A preset that is no
 * layer (or has no content) leaves the list unchanged (as a copy). Layer
 * variants are resolved against `allPresets` (`resolve.ts`).
 */
export function assignLayer(
  assignments: readonly LayerAssignment[],
  layer: Preset,
  fixtureIds: readonly LayerFixtureId[],
  allPresets: readonly Preset[],
): LayerAssignment[] {
  const slots = layerSlotsOf(resolveLayerPreset(layer, allPresets));
  const ids = uniqueIds(fixtureIds);
  if (slots.length === 0 || ids.length === 0) return [...assignments];
  const keys = new Set(slots.map(keyOf));
  const added = new Set(ids.map(idKey));
  // Resolved presets by id (memoized per array): variants carry their slots.
  const presets = resolvedPresetMap(allPresets);

  const next: LayerAssignment[] = [];
  let own = -1;
  let lastPartial = -1;
  for (const a of assignments) {
    if (a.presetId === layer.id) {
      if (own === -1) own = next.length;
      next.push(a);
      continue;
    }
    const other = presets.get(a.presetId);
    const otherKeys = other ? layerSlotsOf(other).map(keyOf) : [];
    const shared = otherKeys.filter(k => keys.has(k));
    if (shared.length === 0) {
      next.push(a);
    } else if (shared.length === otherKeys.length) {
      const rest = without(a, added);
      if (rest.fixtureIds.length > 0) next.push(rest);
    } else {
      // Partial overlap: kept; the layer must come after it on shared fixtures.
      if (a.fixtureIds.some(id => added.has(idKey(id)))) lastPartial = next.length;
      next.push(a);
    }
  }

  if (own === -1) {
    next.push({ presetId: layer.id, fixtureIds: ids });
    return next;
  }
  if (lastPartial > own) {
    // Move these fixtures to a new assignment after the partial one.
    const rest = without(next[own]!, added);
    if (rest.fixtureIds.length > 0) next[own] = rest;
    else next.splice(own, 1);
    next.push({ presetId: layer.id, fixtureIds: ids });
    return next;
  }
  // Own assignment already wins: union, existing order first.
  const a = next[own]!;
  const have = new Set(a.fixtureIds.map(idKey));
  const extra = ids.filter(id => !have.has(idKey(id)));
  if (extra.length > 0) next[own] = { presetId: a.presetId, fixtureIds: [...a.fixtureIds, ...extra] };
  return next;
}

/**
 * Removes the layer `presetId` from `fixtureIds` (from all its fixtures
 * when omitted); assignments left empty are dropped.
 */
export function unassignLayer(
  assignments: readonly LayerAssignment[],
  presetId: string,
  fixtureIds?: readonly LayerFixtureId[],
): LayerAssignment[] {
  const gone = fixtureIds ? new Set(fixtureIds.map(idKey)) : null;
  const next: LayerAssignment[] = [];
  for (const a of assignments) {
    if (a.presetId !== presetId) {
      next.push(a);
      continue;
    }
    if (!gone) continue;
    const rest = without(a, gone);
    if (rest.fixtureIds.length > 0) next.push(rest);
  }
  return next;
}

// Target rule L4: `target-rule.ts` (re-exported here for existing imports).
export { resolveLayerTarget } from './target-rule';
export type { LayerTargetArgs } from './target-rule';
