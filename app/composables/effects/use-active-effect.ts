/**
 * The effects the properties panel and the timeline edit (effect-editor plan
 * §2.2, §4.1): the panel's category + the current fixture selection. Every
 * writer — panel tabs, canvas overlay, toolbar, timeline — edits through
 * this composable.
 *
 * One effect per (category, layer): a selection can touch several effects of
 * the motion or texture layer ("Motion A" and "Motion B"); they are the
 * timeline's groups (`groups`). The effect a layer edits (`effectOf`):
 * - the focused effect — the group of the selected timeline element — so a
 *   click on an element of "Motion B" makes every edit go to Motion B;
 * - otherwise the single effect the selection shows (`findEffectForSelection`,
 *   opening never splits), or null for a mixed / unprogrammed selection.
 *
 * - `update` = one finished action = one undo step. On the first edit the
 *   selection is split off / a new effect created (`resolveEffectForEdit`,
 *   narrowed to the focused effect's selected members) and that structural
 *   change lands in the same undo step.
 * - `preview` → `commitPreview` / `cancelPreview` = a drag: live in the
 *   engine (`engineStore.previewEffect`) without history, one `SetEffect`
 *   with the drag-start snapshot as `before` on release, Esc restores the
 *   drag-start state (rules 7, 10).
 *
 * Edits go to the active tab's layer. Panel context (category, fixtures) is
 * mirrored into the effect-editor store by FixturePropertiesSidebar;
 * `useActiveEffectSync` (installed once by the sidebar) keeps the editor
 * store's session key and element ids in sync with the model from any source
 * (local, undo, sync, agent — D8).
 */
import { computed, shallowRef, watch } from 'vue';
import type { ComputedRef } from 'vue';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { effectsForSelection, findEffectForSelection, resolveEffectForEdit } from '~/utils/effects/effect-identity';
import type { EffectEditResolution } from '~/utils/effects/effect-identity';
import { cloneEffect, cloneEffects, createEffect } from '~/utils/effects/defaults';
import type { Effect, EffectLayer } from '~/utils/effects/types';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import {
  editChanges, focusedEffect, inCategory, layerElementIds, panelSelectionKey, representativeChaser, sameElementIds,
} from './active-effect-core';
import type { LayerGroups } from './active-effect-core';

/** Public API (see file header). */
export interface ActiveEffect {
  /** Effect the active tab edits (focused group, else the selection's single effect); null if none yet or the panel is closed. */
  effect: ComputedRef<Effect | null>;
  /** Effect of the steps layer (step gradients) for the selection. */
  stepsEffect: ComputedRef<Effect | null>;
  /** Effects of the motion and texture layer the selection touches (timeline groups, list order). */
  groups: ComputedRef<LayerGroups>;
  /** Effect focused by the timeline selection (member mode), or null. */
  focused: ComputedRef<Effect | null>;
  /** Category the panel shows, or null. */
  category: ComputedRef<ChannelCategoryKey | null>;
  /** Edited fixtures. */
  fixtures: ComputedRef<Fixture[]>;
  /** Representative chaser of the edited channels (the Steps layer). */
  stepsChaser: ComputedRef<ChannelChaserConfig | null>;
  /** Splits/creates on first edit (own undo step if structural) and returns the effect to edit. */
  ensureEffect(): Effect;
  /**
   * One undo step (SetEffect / CompositeCommand). The mutator runs
   * synchronously. `target` = an effect id to edit instead of the focused one
   * (a timeline group's own controls).
   */
  update(mutator: (e: Effect) => Effect, description: string, target?: string | null): void;
  /** Live preview during a drag (no history); `target` as in `update`, read at drag start. */
  preview(mutator: (e: Effect) => Effect, target?: string | null): void;
  /** Ends a drag: one undo step from the drag-start snapshot. */
  commitPreview(description: string): void;
  /** Esc during a drag: restores the drag-start state. */
  cancelPreview(): void;
}

// ── Drag state (module-wide: one drag at a time) ─────────────────────────────

interface DragState {
  /** Effect list before the drag (restored on cancel). */
  listBefore: Effect[];
  /** Structural split/create resolved at drag start (applied without history). */
  resolution: EffectEditResolution;
  /** Last previewed effect. */
  current: Effect;
}

let drag: DragState | null = null;

/**
 * Last previewed effect, reactive: groups and `effect` show it while a drag
 * runs, so every reader (timeline blocks, panel, canvas) follows the drag
 * live — the model list only changes on commit.
 */
const previewed = shallowRef<Effect | null>(null);

/** `e`, or the previewed copy when a drag runs on it. */
function withPreview(e: Effect): Effect {
  const p = previewed.value;
  return p && p.id === e.id ? p : e;
}

// ── Composable ───────────────────────────────────────────────────────────────

export function useActiveEffect(): ActiveEffect {
  const engineStore = useEngineStore();
  const editor = useEffectEditorStore();
  const { effects } = storeToRefs(engineStore);
  const { panelCategory, panelFixtures, activeTab, selection } = storeToRefs(editor);

  const category = computed(() => panelCategory.value);
  const fixtures = computed(() => panelFixtures.value);
  const fixtureIds = computed(() => fixtures.value.map(f => f.id));

  const groups = computed<LayerGroups>(() => {
    const cat = category.value;
    if (!cat) return { motion: [], texture: [] };
    const of = (layer: 'motion' | 'texture') => effectsForSelection(effects.value, cat, layer, fixtureIds.value).map(withPreview);
    return { motion: of('motion'), texture: of('texture') };
  });

  const focused = computed(() => focusedEffect(groups.value, selection.value));

  /** Effect a layer edits: the focused group on its layer, else the selection's single effect. */
  function effectOf(layer: EffectLayer): Effect | null {
    const cat = category.value;
    if (!cat) return null;
    const f = focused.value;
    if (f && f.layer === layer) return f;
    // Only an effect of the current canvas face is the one a layer edits.
    const found = findEffectForSelection(effects.value, cat, layer, fixtureIds.value, useCanvasViewStore().face).effect;
    return found ? withPreview(found) : null;
  }

  const effect = computed(() => effectOf(activeTab.value));
  const stepsEffect = computed(() => effectOf('steps'));

  const stepsChaser = computed(() => (category.value ? representativeChaser(fixtures.value, category.value) : null));

  /**
   * Resolves the first edit of the active layer (narrowed to `target`, else
   * to the focused group); null when the panel has no category or selection.
   */
  function resolve(target?: string | null): EffectEditResolution | null {
    const cat = category.value;
    if (!cat) return null;
    const layer = activeTab.value;
    const f = focused.value;
    const focusedId = target ?? (f && f.layer === layer ? f.id : null);
    // A new effect takes the current canvas face (view faces plan, Phase 5).
    return resolveEffectForEdit(effects.value, cat, layer, fixtureIds.value, { focusedId, view: useCanvasViewStore().face });
  }

  function ensureEffect(): Effect {
    const res = resolve();
    if (!res) {
      console.warn('[useActiveEffect] ensureEffect without category or selection');
      return createEffect(category.value ?? 'color', activeTab.value, fixtureIds.value, undefined, useCanvasViewStore().face);
    }
    if (res.changes.length > 0) engineStore.commitEffectChanges(res.changes, 'Create Effect');
    return res.effect;
  }

  function update(mutator: (e: Effect) => Effect, description: string, target?: string | null) {
    const res = resolve(target);
    if (!res) return;
    const edited = mutator(cloneEffect(res.effect));
    const changes = editChanges(res, edited);
    if (changes.length === 0) return;
    engineStore.commitEffectChanges(changes, description);
  }

  function preview(mutator: (e: Effect) => Effect, target?: string | null) {
    if (!drag) {
      const res = resolve(target);
      if (!res) return;
      const listBefore = cloneEffects(effects.value);
      // A split/create at drag start is applied without history so the
      // preview has an effect to swap; the commit records it.
      if (res.changes.length > 0) engineStore.setEffects(res.effects);
      drag = { listBefore, resolution: res, current: res.effect };
    }
    drag.current = mutator(cloneEffect(drag.resolution.effect));
    previewed.value = drag.current;
    engineStore.previewEffect(drag.current);
  }

  function commitPreview(description: string) {
    const d = drag;
    if (!d) return;
    drag = null;
    previewed.value = null;
    const changes = editChanges(d.resolution, d.current);
    if (changes.length === 0) {
      engineStore.previewEffect(null);
      return;
    }
    engineStore.commitEffectChanges(changes, description);
  }

  function cancelPreview() {
    const d = drag;
    if (!d) return;
    drag = null;
    previewed.value = null;
    engineStore.previewEffect(null);
    if (d.resolution.changes.length > 0) engineStore.setEffects(d.listBefore);
  }

  return { effect, stepsEffect, groups, focused, category, fixtures, stepsChaser, ensureEffect, update, preview, commitPreview, cancelPreview };
}

// ── Editor-store sync (install once) ─────────────────────────────────────────

/**
 * Keeps the effect-editor store in sync with the panel: opens the session of
 * the current (category, selection) — closes it when the panel closes — and
 * reports the element ids per layer over all groups whenever they change,
 * from any source, so auto-open (D8) and selection pruning work. Also
 * mirrors the edited step: Steps selection ⇄ chaser `activeEditStep`.
 */
export function useActiveEffectSync(): void {
  const editor = useEffectEditorStore();
  const active = useActiveEffect();

  /** Store key of the panel session (null = panel closed). */
  const key = computed(() => {
    const cat = active.category.value;
    if (!cat || active.fixtures.value.length === 0) return null;
    return panelSelectionKey(cat, active.fixtures.value.map(f => f.id));
  });

  const ids = computed(() => layerElementIds(active.groups.value, active.stepsChaser.value));

  // Panel session: open / switch / close (rule 19 is applied by the reducer).
  watch(key, (k) => {
    if (k === null) {
      if (editor.effectId !== null) editor.closeEffect();
      return;
    }
    if (k !== editor.effectId) editor.openEffect(k, ids.value);
    applyCategoryRequest();
  }, { immediate: true });

  /** A timeline press in another category: once its session is open, select / switch tab. */
  function applyCategoryRequest() {
    const req = editor.categoryRequest;
    if (!req || req.category !== active.category.value) return;
    editor.clearCategoryRequest();
    if (req.select) editor.select(req.select.layer, req.select.id);
    else if (req.tab) editor.selectTab(req.tab);
  }

  // Element ids from any source (rule 18 growth, pruning).
  watch(ids, (next, prev) => {
    if (editor.effectId === null || (prev && sameElementIds(next, prev))) return;
    editor.elementsChanged(next);
  });

  // Steps: the edited step is the Steps selection (store follows the chaser).
  watch(() => [active.stepsChaser.value?.activeEditStep, editor.activeTab, editor.effectId] as const, ([step, tab]) => {
    if (step === undefined || tab !== 'steps' || editor.effectId === null) return;
    const sel = editor.selection;
    if (sel?.layer === 'steps' && sel.id === String(step)) return;
    editor.select('steps', String(step));
  }, { immediate: true });

  // Steps: a step selected elsewhere (timeline) becomes the edited step.
  // Session UI state like the selection, so no history (rule 30).
  watch(() => editor.selection, (sel) => {
    const cat = active.category.value;
    if (sel?.layer !== 'steps' || !cat) return;
    const index = Number(sel.id);
    if (!Number.isInteger(index) || active.stepsChaser.value?.activeEditStep === index) return;
    for (const f of active.fixtures.value) {
      for (const c of f.channels) {
        if (inCategory(cat, c.type, c.role) && index < c.chaserConfig.stepsCount) c.chaserConfig.activeEditStep = index;
      }
    }
    useEngineStore().markChannelsDirty();
  });
}
