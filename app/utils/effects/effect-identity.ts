/**
 * Effect identity (effect-editor plan §2.2): an effect is keyed by
 * `(category, layer, fixture set)` and a fixture belongs to at most one
 * effect per (category, layer) — Motion A or Motion B, never both.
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
 *
 * A focused effect (an element of it is selected in the timeline) narrows the
 * selection to its selected members first, so an edit never touches the
 * other effects of a mixed selection; the rules above then decide between
 * editing in place (all members selected) and splitting them off.
 *
 * `toggleEffectMember` is the explicit assignment of the timeline's member
 * mode: a fixture joins the focused effect (leaving its old effect of that
 * layer) or leaves it.
 */
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import { newUuid } from '~/utils/ids';
import { cloneEffect, createEffect } from './defaults';
import type { Effect, EffectLayer } from './types';
import { viewFaceOrDefault, type ViewFace } from '~/utils/views/view-faces';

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

/** True when `e` is an effect of the (category, layer) slot. */
function inSlot(e: Effect, category: ChannelCategoryKey, layer: EffectLayer): boolean {
  return e.category === category && e.layer === layer;
}

/**
 * Effects of the (category, layer) slot that contain at least one selected
 * fixture, in list order — the groups the timeline shows for a selection.
 */
export function effectsForSelection(
  effects: readonly Effect[],
  category: ChannelCategoryKey,
  layer: EffectLayer,
  selection: readonly FixtureId[],
): Effect[] {
  const sel = new Set(selection);
  return effects.filter(e => inSlot(e, category, layer) && e.fixtureIds.some(id => sel.has(id)));
}

/**
 * Finds the effect a selection shows, without changing anything. With a
 * `face`, only effects computing in that view face count (the face is part
 * of an effect's identity): editing in another face starts a new effect
 * instead of changing one that computes on a different projection.
 */
export function findEffectForSelection(
  effects: readonly Effect[],
  category: ChannelCategoryKey,
  layer: EffectLayer,
  selection: readonly FixtureId[],
  face?: ViewFace,
): EffectLookup {
  const ids = uniqueIds(selection);
  if (ids.length === 0) return { effect: null, relation: 'none' };
  const sel = new Set(ids);
  const all = effectsForSelection(effects, category, layer, ids);
  const hits = face ? all.filter(e => viewFaceOrDefault(e.view) === face) : all;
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

/** Options of `resolveEffectForEdit`. */
export interface EditOptions {
  /**
   * Effect focused in the timeline: the edit applies to its selected members
   * only (the other effects of a mixed selection stay untouched). Ignored
   * when it is not an effect of the slot or has no selected member.
   */
  focusedId?: string | null;
  /** Id factory (injectable for tests). */
  newId?: () => string;
  /**
   * Canvas view face of the edit (view faces plan, Phase 5): only effects of
   * this face are reused (rules 1–3), a NEW effect takes it (rule 4). Split
   * copies keep their effect's face (which equals it). Undefined = any face
   * is reused and new effects compute in top.
   */
  view?: ViewFace;
}

/** Fresh ids for every motion segment and texture (the copy left behind by a split). */
function withFreshElementIds(effect: Effect, newId: () => string): Effect {
  return {
    ...effect,
    motion: { ...effect.motion, items: effect.motion.items.map(s => ({ ...s, id: newId() })) },
    texture: { ...effect.texture, items: effect.texture.items.map(t => ({ ...t, id: newId() })) },
  };
}

/**
 * Prepares the first edit of a selection in one (category, layer) slot.
 * Returns null for an empty selection.
 */
export function resolveEffectForEdit(
  effects: readonly Effect[],
  category: ChannelCategoryKey,
  layer: EffectLayer,
  selection: readonly FixtureId[],
  options: EditOptions = {},
): EffectEditResolution | null {
  const newId = options.newId ?? newUuid;
  let ids = uniqueIds(selection);
  // A focused effect narrows the selection to its selected members.
  const focused = options.focusedId ? effects.find(e => e.id === options.focusedId && inSlot(e, category, layer)) : undefined;
  if (focused) {
    const members = ids.filter(id => focused.fixtureIds.includes(id));
    if (members.length > 0) ids = members;
  }
  if (ids.length === 0) return null;
  const sel = new Set(ids);
  // Only effects of the edit's face are reused (rules 1–3); rule 4 still
  // takes the selected fixtures away from effects of every face.
  const { effect, relation } = findEffectForSelection(effects, category, layer, ids, options.view);

  // Rule 1: nothing structural changes.
  if (relation === 'exact' && effect) {
    return { effects: [...effects], effect, changes: [], relation };
  }

  // Rule 2: split, the selected fixtures move to a copy. The edited copy
  // keeps the element ids (the timeline selection stays valid); the rest
  // left behind gets fresh ones, so element ids stay unique across effects.
  if (relation === 'subset' && effect) {
    const copy: Effect = { ...cloneEffect(effect), id: newId(), fixtureIds: ids };
    const rest: Effect = withFreshElementIds({ ...cloneEffect(effect), fixtureIds: effect.fixtureIds.filter(id => !sel.has(id)) }, newId);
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
  const created = createEffect(category, layer, ids, newId(), options.view);
  const changes: EffectChange[] = [];
  const next: Effect[] = [];
  for (const e of effects) {
    if (!inSlot(e, category, layer) || !e.fixtureIds.some(id => sel.has(id))) {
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

// ── Membership ───────────────────────────────────────────────────────────────

/** Result of `assignMembers` / `toggleEffectMember`. */
export interface MembershipChange {
  /** The next effect list (input list untouched). */
  effects: Effect[];
  /** Per-effect changes (one undo step); empty when nothing changed. */
  changes: EffectChange[];
  /** True when the fixtures joined the effect, false when they left. */
  joined: boolean;
  /**
   * Joining fixtures: the effect each one left (its state just before), so
   * leaving later can put it back there (`origins` of the next call).
   */
  left: Map<FixtureId, Effect>;
}

/**
 * Assign mode of the timeline: `fixtureIds` join the effect `effectId`
 * (`join`) or leave it.
 *
 * - Joining takes each fixture out of its old effect of the same (category,
 *   layer) — deleted when it empties — and reports that effect in `left`.
 * - Leaving puts each fixture back into the effect it came from
 *   (`origins`): into that effect when it still exists in the slot, else
 *   into a re-created copy of it. Without an origin the fixture just leaves.
 *   The target is deleted when its last fixture leaves.
 *
 * Null for an unknown effect.
 */
export function assignMembers(
  effects: readonly Effect[],
  effectId: string,
  fixtureIds: readonly FixtureId[],
  join: boolean,
  origins: ReadonlyMap<FixtureId, Effect> = new Map(),
): MembershipChange | null {
  const target = effects.find(e => e.id === effectId);
  if (!target) return null;
  const work = new Map<string, Effect | null>(effects.map(e => [e.id, e] as const));
  const created: string[] = [];
  const left = new Map<FixtureId, Effect>();
  /** Writable copy of an effect in the working set. */
  const edit = (id: string): Effect => {
    const cur = work.get(id)!;
    const copy = effects.find(e => e.id === id) === cur ? cloneEffect(cur) : cur;
    work.set(id, copy);
    return copy;
  };
  /** Removes `f` from effect `id`; an emptied effect is deleted. */
  const remove = (id: string, f: FixtureId) => {
    const e = edit(id);
    e.fixtureIds = e.fixtureIds.filter(x => x !== f);
    if (e.fixtureIds.length === 0) work.set(id, null);
  };

  for (const f of new Set(fixtureIds)) {
    const t = work.get(target.id) ?? null;
    const member = !!t && t.fixtureIds.includes(f);
    if (join && !member) {
      if (!t) continue;
      const old = [...work.values()].find(e => e && e.id !== target.id && inSlot(e, target.category, target.layer) && e.fixtureIds.includes(f));
      if (old) {
        left.set(f, cloneEffect(old));
        remove(old.id, f);
      }
      edit(target.id).fixtureIds.push(f);
    }
    else if (!join && member) {
      remove(target.id, f);
      const origin = origins.get(f);
      if (!origin || !inSlot(origin, target.category, target.layer) || origin.id === target.id) continue;
      const back = work.get(origin.id);
      if (back) {
        if (!back.fixtureIds.includes(f)) edit(origin.id).fixtureIds.push(f);
      }
      else {
        // The origin was deleted (emptied): bring it back with this fixture.
        work.set(origin.id, { ...cloneEffect(origin), fixtureIds: [f] });
        if (!effects.some(e => e.id === origin.id) && !created.includes(origin.id)) created.push(origin.id);
      }
    }
  }

  const changes: EffectChange[] = [];
  const next: Effect[] = [];
  for (const e of effects) {
    const after = work.get(e.id) ?? null;
    if (after !== e) changes.push({ effectId: e.id, before: e, after });
    if (after) next.push(after);
  }
  for (const id of created) {
    const after = work.get(id) ?? null;
    if (!after) continue;
    changes.push({ effectId: id, before: null, after });
    next.push(after);
  }
  return { effects: next, changes, joined: join, left };
}

/**
 * Single-fixture toggle: `fixtureId` joins the effect when it is no member,
 * else leaves it (back to its origin, see `assignMembers`).
 */
export function toggleEffectMember(
  effects: readonly Effect[],
  effectId: string,
  fixtureId: FixtureId,
  origins: ReadonlyMap<FixtureId, Effect> = new Map(),
): MembershipChange | null {
  const target = effects.find(e => e.id === effectId);
  if (!target) return null;
  return assignMembers(effects, effectId, [fixtureId], !target.fixtureIds.includes(fixtureId), origins);
}
