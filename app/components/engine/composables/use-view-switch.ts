/**
 * View switch state of the 2D editor (view faces plan, Phases 2, 5 and 6).
 *
 * - `useViewSwitchVisible()`: whether the view cube (and the view shortcuts)
 *   are offered: `needsViewSwitch` over all fixtures and every face bound
 *   to an effect element (segment, texture, gradient), modifier instance or
 *   preset effect row.
 * - `useViewFaceSync()` (install once, FixtureWorkspace): keeps the canvas
 *   face valid —
 *   · back to `top` when the switch disappears,
 *   · reset (face + per-face cameras) when another project opens,
 *   · F1: focusing an element (timeline / canvas selection of a segment or
 *     texture, a selected gradient stop) bound to another face switches the
 *     canvas there.
 * - `viewFaceShortcuts(enabled)`: `view.*` shortcut handlers for `useShortcuts`.
 *
 * The face lives on each element (view per element); the canvas tools work
 * in every face, and the overlay simply draws the elements of the current
 * face only (`EffectCanvasOverlay`).
 *
 * The face itself is UI state in `canvas-view-store` (no project, no history).
 */
import { computed, watch, type ComputedRef } from 'vue';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useActiveEffect } from '~/composables/effects/use-active-effect';
import { ViewSwitchTracker } from '~/utils/views/needs-view-switch';
import { boundFace, collectBoundViews } from '~/utils/views/bound-views';
import { DEFAULT_VIEW_FACE, type ViewFace } from '~/utils/views/view-faces';
import { getStepGradient } from '~/utils/effects/gradient';
import type { EditorSelection } from '~/utils/effects/editor-state';
import type { Effect } from '~/utils/effects/types';
import type { LayerGroups } from '~/composables/effects/active-effect-core';
import type { ShortcutId } from '~/utils/shortcuts/shortcut-registry';

// ── Pure rules ───────────────────────────────────────────────────────────────

/** Face to fall back to when the switch hides, or null to keep the face. */
export function fallbackFace(visible: boolean, face: ViewFace): ViewFace | null {
  return !visible && face !== DEFAULT_VIEW_FACE ? DEFAULT_VIEW_FACE : null;
}

/**
 * F1: face the canvas should switch to for a newly focused element /
 * modifier instance, or null when it already computes in the current face.
 */
export function faceToFollow(item: { view?: ViewFace } | null | undefined, face: ViewFace): ViewFace | null {
  if (!item) return null;
  const f = boundFace(item);
  return f !== face ? f : null;
}

/** A focused element: a stable key (focus changes) and its stored face. */
export interface FocusedElement {
  key: string;
  view?: ViewFace;
}

/**
 * F1: the element the user focused, or null. A selected motion segment or
 * texture (searched in every group of its layer), or the gradient of the
 * selected step once one of its stops is selected (a step selection alone
 * is set automatically when the panel opens, so it never switches).
 */
export function focusedElement(
  groups: LayerGroups,
  stepsEffect: Effect | null,
  selection: EditorSelection | null,
  gradientStop: number | null,
): FocusedElement | null {
  if (!selection) return null;
  if (selection.layer === 'motion') {
    const seg = groups.motion.flatMap(e => e.motion.items).find(s => s.id === selection.id);
    return seg ? { key: `motion:${seg.id}`, view: seg.view } : null;
  }
  if (selection.layer === 'texture') {
    const t = groups.texture.flatMap(e => e.texture.items).find(x => x.id === selection.id);
    return t ? { key: `texture:${t.id}`, view: t.view } : null;
  }
  const step = Number(selection.id);
  if (gradientStop === null || !stepsEffect || !Number.isInteger(step)) return null;
  const g = getStepGradient(stepsEffect, step);
  return g ? { key: `gradient:${stepsEffect.id}:${step}`, view: g.view } : null;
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

/** One visibility computed per engine store (its tracker keeps per-fixture state). */
const visibleByStore = new WeakMap<object, ComputedRef<boolean>>();

/**
 * Whether the 2D editor offers faces other than `top` (view cube shown).
 * One shared computed per store: `needsViewSwitch` kept up to date from the
 * store's model change feed (`ViewSwitchTracker`), so a drag frame costs the
 * moved fixtures instead of a pass over every head.
 */
export function useViewSwitchVisible(): ComputedRef<boolean> {
  const engineStore = useEngineStore();
  const shared = visibleByStore.get(engineStore);
  if (shared) return shared;
  const { flatFixtures, effects, modifiers, savedPresets, layoutRevision } = storeToRefs(engineStore);
  const tracker = new ViewSwitchTracker();
  const changes = engineStore.subscribeModelChanges();
  let listVersion = -1;
  const visible = computed(() => {
    // Fixtures are mutated in place; the layout revision bumps on every
    // position / orientation change, so it is the recompute signal.
    void layoutRevision.value;
    const list = flatFixtures.value;
    const version = engineStore.fixtureListVersion();
    const sameList = version === listVersion;
    listVersion = version;
    return tracker.update(list, sameList, changes.take(), collectBoundViews(effects.value, modifiers.value, savedPresets.value));
  });
  visibleByStore.set(engineStore, visible);
  return visible;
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
  const editor = useEffectEditorStore();

  // No switch needed any more (fixtures flat again, no bound effect): top.
  watch([visible, () => view.face], ([v, f]) => {
    const next = fallbackFace(v, f);
    if (next) view.setFace(next);
  }, { immediate: true });

  // Another project: forget the face and the per-face cameras.
  watch(currentProjectId, () => view.reset());

  // F1: an element focused (selected in the timeline, panel or canvas) that
  // computes in another face pulls the canvas there. Only a change of the
  // focused element switches, so the user can still look at other faces
  // while it stays selected (its glyphs simply are not drawn there).
  const focused = computed(() => focusedElement(active.groups.value, active.stepsEffect.value, editor.selection, editor.selectedGradientStop));
  watch(() => focused.value?.key ?? null, (key) => {
    if (key === null) return;
    const next = faceToFollow(focused.value, view.face);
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
