/**
 * Assign mode of the effect timeline: with the header's assign button on, a
 * canvas click on a fixture adds it to the assigned effect or removes it,
 * instead of changing the selection.
 *
 * - The assigned effect: the focused group (its element is selected), or the
 *   only group of the active layer. Without one the mode cannot start (the
 *   button is disabled) and switches itself off.
 * - A fixture outside the effect joins it and leaves its old effect of the
 *   same (category, layer); a fixture that is a member leaves it (an effect
 *   without fixtures is deleted). Only the edited layer changes: the
 *   fixture's other layers and its steps stay as they are.
 * - A joining fixture outside the fixture selection is added to the
 *   selection, so the next edit of the effect (which applies to its selected
 *   members) keeps it. The timeline selection survives that switch (the
 *   editor reducer carries a still-shown element over).
 * - Every toggle is one undo step. The cursor hint (`hint`) tells before the
 *   click whether a fixture joins or leaves; the canvas outlines members in
 *   the selection yellow and selected non-members dimmed (`outlines`).
 */
import { computed } from 'vue';
import type { ComputedRef } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { toggleEffectMember } from '~/utils/effects/effect-identity';
import type { Effect } from '~/utils/effects/types';
import { effectMembersLabel } from '~/utils/engine/fixture-set-label';
import { useActiveEffect } from './use-active-effect';

type FixtureId = string | number;

/** Layer names (undo labels, cursor hint). */
const LAYER_NAMES = { motion: 'Motion', texture: 'Texture' } as const;

/** What a click on a fixture would do in assign mode. */
export interface MemberHint {
  /** True = the fixture joins the effect, false = it leaves. */
  join: boolean;
  /** Name of the effect: layer + its fixtures ("Motion · Front"). */
  label: string;
}

/** Public API. */
export interface EffectMembership {
  /** Effect assign mode would work on (focused group, else the layer's only group), or null. */
  candidate: ComputedRef<Effect | null>;
  /** Effect whose members canvas clicks toggle, or null (mode off). */
  target: ComputedRef<Effect | null>;
  /**
   * Canvas outlines of the mode: the target's members and the selected
   * fixtures outside it (ids as strings); empty lists while the mode is off.
   */
  outlines: ComputedRef<{ members: string[]; dimmed: string[] }>;
  /** What a click on `fixtureId` would do, or null (mode off). */
  hint(fixtureId: FixtureId): MemberHint | null;
  /** Toggles `fixtureId` in the target effect (one undo step); false when the mode is off. */
  toggle(fixtureId: FixtureId): boolean;
}

export function useEffectMembership(): EffectMembership {
  const engineStore = useEngineStore();
  const editor = useEffectEditorStore();
  const active = useActiveEffect();

  const candidate = computed<Effect | null>(() => {
    const layer = editor.activeTab;
    if (layer === 'steps') return null;
    const f = active.focused.value;
    if (f && f.layer === layer) return f;
    const groups = active.groups.value[layer];
    return groups.length === 1 ? groups[0]! : null;
  });

  /** Mode on (header button) with the Select tool and no Reassign session running. */
  const target = computed<Effect | null>(() => {
    if (!editor.assigning || editor.activeTool !== 'select' || editor.reassign) return null;
    return candidate.value;
  });

  const outlines = computed(() => {
    const effect = target.value;
    if (!effect) return { members: [], dimmed: [] };
    const members = effect.fixtureIds.map(String);
    const set = new Set(members);
    return { members, dimmed: active.fixtures.value.map(f => String(f.id)).filter(id => !set.has(id)) };
  });

  /** "Motion · Front" (or just "Motion" when the effect has exactly the selection). */
  const targetLabel = computed(() => {
    const effect = target.value;
    if (!effect || effect.layer === 'steps') return '';
    const names = new Map(engineStore.flatFixtures.map(f => [f.id, f.name] as const));
    const selected = new Set(active.fixtures.value.map(f => f.id));
    const members = effectMembersLabel(effect.fixtureIds, selected, id => names.get(id), engineStore.sceneNodes);
    return members ? `${LAYER_NAMES[effect.layer]} · ${members}` : LAYER_NAMES[effect.layer];
  });

  /** The model's id for a canvas id (the hit test may answer with strings). */
  function modelId(fixtureId: FixtureId): FixtureId {
    return engineStore.flatFixtures.find(f => String(f.id) === String(fixtureId))?.id ?? fixtureId;
  }

  function hint(fixtureId: FixtureId): MemberHint | null {
    const effect = target.value;
    if (!effect) return null;
    const id = String(fixtureId);
    return { join: !effect.fixtureIds.some(m => String(m) === id), label: targetLabel.value };
  }

  function toggle(fixtureId: FixtureId): boolean {
    const effect = target.value;
    if (!effect || effect.layer === 'steps') return false;
    const id = modelId(fixtureId);
    const res = toggleEffectMember(engineStore.effects, effect.id, id);
    if (!res || res.changes.length === 0) return false;
    const name = LAYER_NAMES[effect.layer];
    engineStore.commitEffectChanges(res.changes, res.joined ? `Add to ${name}` : `Remove from ${name}`);
    // A joining fixture outside the selection becomes part of it.
    const selected = active.fixtures.value.some(f => String(f.id) === String(id));
    if (res.joined && !selected) engineStore.selectedIds = new Set([...engineStore.selectedIds, id]);
    return true;
  }

  return { candidate, target, outlines, hint, toggle };
}
