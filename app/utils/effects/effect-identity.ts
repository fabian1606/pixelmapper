/**
 * Effect identity (effect-editor plan §2.2): an effect is keyed by
 * `(category, fixture set)` and a fixture belongs to at most one effect per
 * category.
 *
 * - `findEffectForSelection` is the read-only lookup the panel uses to show
 *   an effect; opening the panel never splits.
 * - `resolveEffectForEdit` runs on the first edit: it returns the next effect
 *   list, the effect to edit and the per-effect changes, which the caller
 *   turns into one undo step together with the edit
 *   (`buildEffectEditCommand`).
 *
 * The rules mirror the former modifier split in `use-chaser-modifiers.ts`
 * (`getSafeEffectToMutate`):
 * 1. selection = an effect's fixtures → edit that effect;
 * 2. selection ⊂ one effect → the selected fixtures move to a copy (new id),
 *    the rest keep the original;
 * 3. selection ⊃ one effect and touches no other effect → that effect grows
 *    to the selection (former "expand in place");
 * 4. otherwise (several effects or none) → a new empty effect for the
 *    selection, taking the fixtures out of their old effects.
 * Effects left without fixtures are deleted.
 */
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import { newUuid } from '~/utils/ids';
import { cloneEffect, createEffect } from './defaults';
import type { Effect } from './types';

// ── Types ────────────────────────────────────────────────────────────────────

type FixtureId = string | number;

/** How the selection relates to the effects of its category. */
export type SelectionRelation = 'exact' | 'subset' | 'superset' | 'mixed' | 'none';

/** Result of the read-only lookup. */
export interface EffectLookup {
  /** The effect whose content the panel shows (null = nothing programmed). */
  effect: Effect | null;
  relation: SelectionRelation;
}

/** One effect before/after an edit (null = absent); maps 1:1 onto `SetEffect`. */
export interface EffectChange {
  effectId: string;
  before: Effect | null;
  after: Effect | null;
}

/** Result of preparing an edit. */
export interface EffectEditResolution {
  /** The next effect list (input list untouched). */
  effects: Effect[];
  /** The effect the edit applies to (an element of `effects`). */
  effect: Effect;
  /** Structural changes needed before the edit (empty for `exact`). */
  changes: EffectChange[];
  relation: SelectionRelation;
}

// ── Lookup ───────────────────────────────────────────────────────────────────

/** Unique ids of a selection, in order. */
function uniqueIds(ids: readonly FixtureId[]): FixtureId[] {
  return [...new Set(ids)];
}

/** Effects of the category that contain at least one selected fixture. */
function overlapping(effects: readonly Effect[], category: ChannelCategoryKey, sel: ReadonlySet<FixtureId>): Effect[] {
  return effects.filter(e => e.category === category && e.fixtureIds.some(id => sel.has(id)));
}

/** Finds the effect a selection shows, without changing anything. */
export function findEffectForSelection(
  effects: readonly Effect[],
  category: ChannelCategoryKey,
  selection: readonly FixtureId[],
): EffectLookup {
  const ids = uniqueIds(selection);
  if (ids.length === 0) return { effect: null, relation: 'none' };
  const sel = new Set(ids);
  const hits = overlapping(effects, category, sel);
  if (hits.length === 0) return { effect: null, relation: 'none' };
  if (hits.length > 1) return { effect: null, relation: 'mixed' };
  const effect = hits[0]!;
  const coversSelection = ids.every(id => effect.fixtureIds.includes(id));
  const insideSelection = effect.fixtureIds.every(id => sel.has(id));
  if (coversSelection && insideSelection) return { effect, relation: 'exact' };
  if (coversSelection) return { effect, relation: 'subset' };
  if (insideSelection) return { effect, relation: 'superset' };
  // Partial overlap with one effect plus fixtures outside it: a new effect.
  return { effect: null, relation: 'mixed' };
}

// ── Edit ─────────────────────────────────────────────────────────────────────

/**
 * Prepares the first edit of a selection. Returns null for an empty
 * selection. `newId` is injectable for tests.
 */
export function resolveEffectForEdit(
  effects: readonly Effect[],
  category: ChannelCategoryKey,
  selection: readonly FixtureId[],
  newId: () => string = newUuid,
): EffectEditResolution | null {
  const ids = uniqueIds(selection);
  if (ids.length === 0) return null;
  const sel = new Set(ids);
  const { effect, relation } = findEffectForSelection(effects, category, ids);

  // Rule 1: nothing structural changes.
  if (relation === 'exact' && effect) {
    return { effects: [...effects], effect, changes: [], relation };
  }

  // Rule 2: split, the selected fixtures move to a copy.
  if (relation === 'subset' && effect) {
    const rest: Effect = { ...cloneEffect(effect), fixtureIds: effect.fixtureIds.filter(id => !sel.has(id)) };
    const copy: Effect = { ...cloneEffect(effect), id: newId(), fixtureIds: ids };
    const next = effects.map(e => (e.id === effect.id ? rest : e));
    next.push(copy);
    return {
      effects: next,
      effect: copy,
      changes: [
        { effectId: effect.id, before: effect, after: rest },
        { effectId: copy.id, before: null, after: copy },
      ],
      relation,
    };
  }

  // Rule 3: the effect grows to the selection (other fixtures are unassigned).
  if (relation === 'superset' && effect) {
    const grown: Effect = { ...cloneEffect(effect), fixtureIds: [...effect.fixtureIds, ...ids.filter(id => !effect.fixtureIds.includes(id))] };
    return {
      effects: effects.map(e => (e.id === effect.id ? grown : e)),
      effect: grown,
      changes: [{ effectId: effect.id, before: effect, after: grown }],
      relation,
    };
  }

  // Rule 4: a new empty effect steals the selected fixtures.
  const created = createEffect(category, ids, newId());
  const changes: EffectChange[] = [];
  const next: Effect[] = [];
  for (const e of effects) {
    if (e.category !== category || !e.fixtureIds.some(id => sel.has(id))) {
      next.push(e);
      continue;
    }
    const remaining = e.fixtureIds.filter(id => !sel.has(id));
    if (remaining.length === 0) {
      // Empty effects are deleted.
      changes.push({ effectId: e.id, before: e, after: null });
      continue;
    }
    const shrunk: Effect = { ...cloneEffect(e), fixtureIds: remaining };
    changes.push({ effectId: e.id, before: e, after: shrunk });
    next.push(shrunk);
  }
  next.push(created);
  changes.push({ effectId: created.id, before: null, after: created });
  return { effects: next, effect: created, changes, relation };
}

/**
 * Removes fixtures from every effect (e.g. deleted fixtures) and drops the
 * effects left empty. Returns the changes (empty when nothing changed).
 */
export function removeFixturesFromEffects(
  effects: readonly Effect[],
  fixtureIds: readonly FixtureId[],
): { effects: Effect[]; changes: EffectChange[] } {
  const gone = new Set(fixtureIds);
  const changes: EffectChange[] = [];
  const next: Effect[] = [];
  for (const e of effects) {
    if (!e.fixtureIds.some(id => gone.has(id))) {
      next.push(e);
      continue;
    }
    const remaining = e.fixtureIds.filter(id => !gone.has(id));
    if (remaining.length === 0) {
      changes.push({ effectId: e.id, before: e, after: null });
      continue;
    }
    const shrunk: Effect = { ...cloneEffect(e), fixtureIds: remaining };
    changes.push({ effectId: e.id, before: e, after: shrunk });
    next.push(shrunk);
  }
  return { effects: next, changes };
}
