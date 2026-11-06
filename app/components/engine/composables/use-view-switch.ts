/**
 * View switch state of the 2D editor (view faces plan, Phases 2, 5 and 6).
 *
 * - `useViewSwitchVisible()`: whether the view cube (and the view shortcuts)
 *   are offered: `needsViewSwitch` over all fixtures and every face bound
 *   to an effect, modifier instance or preset effect row.
 * - `useViewFaceSync()` (install once, FixtureWorkspace): keeps the canvas
 *   face valid —
 *   · back to `top` when the switch disappears,
 *   · reset (face + per-face cameras) when another project opens,
 *   · F1: focusing an effect bound to another face switches the canvas there.
 * - `viewFaceShortcuts(enabled)`: `view.*` shortcut handlers for `useShortcuts`.
 * - `useEffectFaceMatch()`: whether the focused effect's canvas overlays may
 *   show in the current face (Phase 5 point 5 gating).
 *
 * The face itself is UI state in `canvas-view-store` (no project, no history).
 */
import { computed, watch, type ComputedRef } from 'vue';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { useActiveEffect } from '~/composables/effects/use-active-effect';
import { needsViewSwitch } from '~/utils/views/needs-view-switch';
import { boundFace, collectBoundViews, isShownInFace } from '~/utils/views/bound-views';
import { DEFAULT_VIEW_FACE, type ViewFace } from '~/utils/views/view-faces';
import type { ShortcutId } from '~/utils/shortcuts/shortcut-registry';

// ── Pure rules ───────────────────────────────────────────────────────────────

/** Face to fall back to when the switch hides, or null to keep the face. */
export function fallbackFace(visible: boolean, face: ViewFace): ViewFace | null {
  return !visible && face !== DEFAULT_VIEW_FACE ? DEFAULT_VIEW_FACE : null;
}

/**
 * F1: face the canvas should switch to for a newly focused effect / modifier
 * instance, or null when it already computes in the current face.
 */
export function faceToFollow(item: { view?: ViewFace } | null | undefined, face: ViewFace): ViewFace | null {
  if (!item) return null;
  const f = boundFace(item);
  return f !== face ? f : null;
}

/** Shortcut id of each face (registry scope `design`). */
export const VIEW_SHORTCUT_IDS: Record<ViewFace, ShortcutId> = {
  top: 'view.top',
  bottom: 'view.bottom',
  front: 'view.front',
  back: 'view.back',
  left: 'view.left',
  right: 'view.right',
};

// ── Composables ──────────────────────────────────────────────────────────────

/** Whether the 2D editor offers faces other than `top` (view cube shown). */
export function useViewSwitchVisible(): ComputedRef<boolean> {
  const engineStore = useEngineStore();
  const { flatFixtures, effects, modifiers, savedPresets, layoutRevision } = storeToRefs(engineStore);
  return computed(() => {
    // Fixtures are mutated in place; the layout revision bumps on every
    // position / orientation change, so it is the recompute signal.
    void layoutRevision.value;
    return needsViewSwitch(flatFixtures.value, collectBoundViews(effects.value, modifiers.value, savedPresets.value));
  });
}

/**
 * Installs the face rules (see file header). Call once from the 2D
 * workspace; returns the visibility for the view cube.
 */
export function useViewFaceSync(): { visible: ComputedRef<boolean> } {
  const view = useCanvasViewStore();
  const engineStore = useEngineStore();
  const { currentProjectId } = storeToRefs(engineStore);
  const visible = useViewSwitchVisible();
  const active = useActiveEffect();

  // No switch needed any more (fixtures flat again, no bound effect): top.
  watch([visible, () => view.face], ([v, f]) => {
    const next = fallbackFace(v, f);
    if (next) view.setFace(next);
  }, { immediate: true });

  // Another project: forget the face and the per-face cameras.
  watch(currentProjectId, () => view.reset());

  // F1: an effect focused in the timeline (an element of it selected). Only
  // an explicit focus switches: the selection alone finds effects of the
  // current face only, so building a new effect in a side face is never
  // pulled back to top. Only a change of focus switches, so the user can
  // still look at other faces while an effect stays focused (overlays hide).
  const focusedItem = computed(() => active.focused.value);
  watch(() => focusedItem.value?.id ?? null, (id) => {
    if (id === null) return;
    const next = faceToFollow(focusedItem.value, view.face);
    if (next) view.setFace(next);
  }, { immediate: true });

  return { visible };
}

/**
 * Handlers for the `view.*` shortcuts; `enabled` gates them (2D editor
 * shown and the view switch visible). It is passed to `useShortcuts` as the
 * shortcut gate, so while disabled the keys pass through untouched (no
 * `preventDefault`); the handler checks it again for direct calls.
 */
export function viewFaceShortcuts(enabled: () => boolean): { id: ShortcutId; handler: () => void; enabled: () => boolean }[] {
  const view = useCanvasViewStore();
  return (Object.keys(VIEW_SHORTCUT_IDS) as ViewFace[]).map(face => ({
    id: VIEW_SHORTCUT_IDS[face],
    enabled,
    handler: () => {
      if (enabled()) view.setFace(face);
    },
  }));
}

/**
 * Whether the effect overlays (glyphs, handles, gradient, areas, pattern
 * extras) may show: the focused effect computes in the current face, or no
 * effect is focused. With F1 this is normally true; it guards the case
 * where the user turned to another face while the effect stays focused.
 */
export function useEffectFaceMatch(): ComputedRef<boolean> {
  const view = useCanvasViewStore();
  const { face } = storeToRefs(view);
  const active = useActiveEffect();
  return computed(() => isShownInFace(active.focused.value ?? active.effect.value, face.value));
}
