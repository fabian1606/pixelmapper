/**
 * The effect the properties panel edits (effect-editor plan §2.2, §4.1):
 * the panel's category + the current fixture selection, looked up with
 * `findEffectForSelection` (opening never splits). Every writer — panel
 * tabs, canvas overlay, toolbar, timeline — edits through this composable:
 *
 * - `update` = one finished action = one undo step. On the first edit the
 *   selection is split off / a new effect created (`resolveEffectForEdit`)
 *   and that structural change lands in the same undo step.
 * - `preview` → `commitPreview` / `cancelPreview` = a drag: live in the
 *   engine (`engineStore.previewEffect`) without history, one `SetEffect`
 *   with the drag-start snapshot as `before` on release, Esc restores the
 *   drag-start state (rules 7, 10).
 *
 * Panel context (category, fixtures) is mirrored into the effect-editor
 * store by FixturePropertiesSidebar; `useActiveEffectSync` (installed once by
 * the sidebar) keeps the editor store's shown effect and element ids in sync
 * with the model from any source (local, undo, sync, agent — D8).
 */
import { computed, shallowRef, watch } from 'vue';
import type { ComputedRef } from 'vue';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { findEffectForSelection, resolveEffectForEdit } from '~/utils/effects/effect-identity';
import type { EffectEditResolution } from '~/utils/effects/effect-identity';
import { cloneEffect, cloneEffects, createEffect } from '~/utils/effects/defaults';
import type { Effect } from '~/utils/effects/types';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { editChanges, inCategory, layerElementIds, panelEffectKey, representativeChaser, sameElementIds } from './active-effect-core';

/** Public API (see file header). */
export interface ActiveEffect {
  /** Effect of the panel's category + fixture selection; null if none yet or the panel is closed. */
  effect: ComputedRef<Effect | null>;
  /** Category the panel shows, or null. */
  category: ComputedRef<ChannelCategoryKey | null>;
  /** Edited fixtures. */
  fixtures: ComputedRef<Fixture[]>;
  /** Representative chaser of the edited channels (the Steps layer). */
  stepsChaser: ComputedRef<ChannelChaserConfig | null>;
  /** Splits/creates on first edit (own undo step if structural) and returns the effect to edit. */
  ensureEffect(): Effect;
  /** One undo step (SetEffect / CompositeCommand). The mutator runs synchronously. */
  update(mutator: (e: Effect) => Effect, description: string): void;
  /** Live preview during a drag (no history). */
  preview(mutator: (e: Effect) => Effect): void;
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
 * Last previewed effect, reactive: `effect` shows it while a drag runs, so
 * every reader (timeline blocks, panel, canvas) follows the drag live — the
 * model list only changes on commit.
 */
const previewed = shallowRef<Effect | null>(null);

// ── Composable ───────────────────────────────────────────────────────────────

export function useActiveEffect(): ActiveEffect {
  const engineStore = useEngineStore();
  const editor = useEffectEditorStore();
  const { effects } = storeToRefs(engineStore);
  const { panelCategory, panelFixtures } = storeToRefs(editor);

  const category = computed(() => panelCategory.value);
  const fixtures = computed(() => panelFixtures.value);
  const fixtureIds = computed(() => fixtures.value.map(f => f.id));

  const effect = computed<Effect | null>(() => {
    const cat = category.value;
    if (!cat) return null;
    const found = findEffectForSelection(effects.value, cat, fixtureIds.value).effect;
    const p = previewed.value;
    return p && found && p.id === found.id ? p : found;
  });

  const stepsChaser = computed(() => (category.value ? representativeChaser(fixtures.value, category.value) : null));

  /** Moves the editor store to the effect's (possibly new) id after an edit. */
  function rekey() {
    const cat = category.value;
    if (!cat || editor.effectId === null) return;
    const key = panelEffectKey(effect.value, cat, fixtureIds.value);
    if (key !== editor.effectId) editor.rekeyEffect(key);
  }

  /** Resolves the first edit; null when the panel has no category or selection. */
  function resolve(): EffectEditResolution | null {
    const cat = category.value;
    if (!cat) return null;
    return resolveEffectForEdit(effects.value, cat, fixtureIds.value);
  }

  function ensureEffect(): Effect {
    const res = resolve();
    if (!res) {
      console.warn('[useActiveEffect] ensureEffect without category or selection');
      return createEffect(category.value ?? 'color', fixtureIds.value);
    }
    if (res.changes.length > 0) {
      engineStore.commitEffectChanges(res.changes, 'Create Effect');
      rekey();
    }
    return res.effect;
  }

  function update(mutator: (e: Effect) => Effect, description: string) {
    const res = resolve();
    if (!res) return;
    const edited = mutator(cloneEffect(res.effect));
    const changes = editChanges(res, edited);
    if (changes.length === 0) return;
    engineStore.commitEffectChanges(changes, description);
    rekey();
  }

  function preview(mutator: (e: Effect) => Effect) {
    if (!drag) {
      const res = resolve();
      if (!res) return;
      const listBefore = cloneEffects(effects.value);
      // A split/create at drag start is applied without history so the
      // preview has an effect to swap; the commit records it.
      if (res.changes.length > 0) {
        engineStore.setEffects(res.effects);
        rekey();
      }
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
    rekey();
  }

  function cancelPreview() {
    const d = drag;
    if (!d) return;
    drag = null;
    previewed.value = null;
    engineStore.previewEffect(null);
    if (d.resolution.changes.length > 0) {
      engineStore.setEffects(d.listBefore);
      rekey();
    }
  }

  return { effect, category, fixtures, stepsChaser, ensureEffect, update, preview, commitPreview, cancelPreview };
}

// ── Editor-store sync (install once) ─────────────────────────────────────────

/**
 * Keeps the effect-editor store in sync with the panel: opens the shown
 * effect (by id, or a placeholder key while none exists), closes it when the
 * panel closes and reports the element ids per layer whenever they change —
 * from any source — so auto-open (D8) and selection pruning work. Also
 * mirrors the edited step: Steps selection ⇄ chaser `activeEditStep`.
 */
export function useActiveEffectSync(): void {
  const editor = useEffectEditorStore();
  const active = useActiveEffect();

  /** Store key of what the panel shows (null = panel closed). */
  const key = computed(() => {
    const cat = active.category.value;
    if (!cat || active.fixtures.value.length === 0) return null;
    return panelEffectKey(active.effect.value, cat, active.fixtures.value.map(f => f.id));
  });

  const ids = computed(() => layerElementIds(active.effect.value, active.stepsChaser.value));

  // Shown effect: open / switch / close (rule 19 is applied by the reducer).
  watch(key, (k) => {
    if (k === null) {
      if (editor.effectId !== null) editor.closeEffect();
      return;
    }
    if (k !== editor.effectId) editor.openEffect(k, ids.value);
  }, { immediate: true });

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
