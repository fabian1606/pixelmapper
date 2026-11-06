/**
 * Member mode of the effect timeline: with an element of a motion/texture
 * group selected (its effect is focused), a canvas click on a fixture
 * assigns it to that effect instead of changing the selection.
 *
 * - A fixture outside the effect joins it and leaves its old effect of the
 *   same (category, layer); a fixture that is a member leaves it (an effect
 *   without fixtures is deleted). Only the edited layer changes: the
 *   fixture's other layers and its steps stay as they are.
 * - A joining fixture outside the fixture selection is added to the
 *   selection, so the next edit of the effect (which applies to its selected
 *   members) keeps it. The timeline selection survives that switch (the
 *   editor reducer carries a still-shown element over), so member mode
 *   stays on for the next click.
 * - Every toggle is one undo step. Esc / a click on empty canvas end the
 *   mode like any element selection.
 */
import { computed } from 'vue';
import type { ComputedRef } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { toggleEffectMember } from '~/utils/effects/effect-identity';
import type { Effect } from '~/utils/effects/types';
import { useActiveEffect } from './use-active-effect';

type FixtureId = string | number;

/** Undo labels per layer. */
const LAYER_NAMES = { motion: 'Motion', texture: 'Texture' } as const;

/** Public API. */
export interface EffectMembership {
  /** Effect whose members canvas clicks toggle, or null (mode off). */
  target: ComputedRef<Effect | null>;
  /**
   * Canvas outlines of the mode: the target's members and the selected
   * fixtures outside it (ids as strings); empty lists while the mode is off.
   */
  outlines: ComputedRef<{ members: string[]; dimmed: string[] }>;
  /** Toggles `fixtureId` in the target effect (one undo step); false when the mode is off. */
  toggle(fixtureId: FixtureId): boolean;
}

export function useEffectMembership(): EffectMembership {
  const engineStore = useEngineStore();
  const editor = useEffectEditorStore();
  const active = useActiveEffect();

  /** Mode on: a motion/texture element is selected with the Select tool and no Reassign session runs. */
  const target = computed<Effect | null>(() => {
    const f = active.focused.value;
    if (!f || f.layer === 'steps' || editor.activeTab !== f.layer) return null;
    if (editor.activeTool !== 'select' || editor.reassign) return null;
    return f;
  });

  const outlines = computed(() => {
    const effect = target.value;
    if (!effect) return { members: [], dimmed: [] };
    const members = effect.fixtureIds.map(String);
    const set = new Set(members);
    return { members, dimmed: active.fixtures.value.map(f => String(f.id)).filter(id => !set.has(id)) };
  });

  function toggle(fixtureId: FixtureId): boolean {
    const effect = target.value;
    if (!effect || effect.layer === 'steps') return false;
    // Ids may arrive as strings from the canvas hit test: use the model's id.
    const id = engineStore.flatFixtures.find(f => String(f.id) === String(fixtureId))?.id ?? fixtureId;
    const res = toggleEffectMember(engineStore.effects, effect.id, id);
    if (!res || res.changes.length === 0) return false;
    const name = LAYER_NAMES[effect.layer];
    engineStore.commitEffectChanges(res.changes, res.joined ? `Add to ${name}` : `Remove from ${name}`);
    // A joining fixture outside the selection becomes part of it.
    const selected = active.fixtures.value.some(f => String(f.id) === String(id));
    if (res.joined && !selected) engineStore.selectedIds = new Set([...engineStore.selectedIds, id]);
    return true;
  }

  return { target, outlines, toggle };
}
