import { computed, effectScope, toRaw, type ComputedRef } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import type { ButtonAction, LiveMapping } from '~/utils/live/types';
import {
  buildTargetIndex,
  coveredFixtureKeys,
  isTargetCovered,
  selectTargetKey,
  withTarget,
  type SceneId,
} from '~/utils/live/select-target';

/**
 * Live `select` / `clear-selection` actions (preset-layers plan L11).
 *
 * They write the canvas selection `engineStore.selectedIds` of this client
 * only: nothing is broadcast, persisted or recorded for Step back. Layer
 * buttons then use the selection as their target (rule L4).
 *
 * Lit state comes from two shared computeds (one per engine store): the
 * target index (fixture ids per `group:` / `fixture:` key, rebuilt only when
 * the scene changes) and the covered selection (rebuilt only when the
 * selection Set is replaced). A button's lit check is then two map lookups
 * and a scan over its own target, never a walk of the scene per render.
 */

/** Shared derived selection state. */
interface SelectionState {
  /** Fixture ids per target key. */
  index: ComputedRef<Map<string, SceneId[]>>;
  /** Fixture ids (as strings) the selection covers. */
  covered: ComputedRef<Set<string>>;
  /** Target keys whose whole target is selected right now (filled lazily per selection). */
  lit: ComputedRef<Map<string, boolean>>;
}

/** One shared state per engine store instance (one per Pinia). */
const shared = new WeakMap<object, SelectionState>();

/** Shared computeds of the active engine store (created on first use, detached from components). */
function selectionState(): SelectionState {
  const engineStore = useEngineStore();
  const key = toRaw(engineStore) as object;
  const existing = shared.get(key);
  if (existing) return existing;
  const created = effectScope(true).run(() => {
    const index = computed(() => buildTargetIndex(engineStore.sceneNodes));
    const covered = computed(() => coveredFixtureKeys(engineStore.selectedIds, index.value));
    // A fresh memo per selection / scene change; buttons fill it on first read.
    const lit = computed(() => {
      void covered.value;
      return new Map<string, boolean>();
    });
    return { index, covered, lit };
  })!;
  shared.set(key, created);
  return created;
}

/** Fixture ids of a select target (empty when it has none or it no longer exists). */
export function selectTargetIds(m: LiveMapping): SceneId[] {
  const key = selectTargetKey(m);
  return key ? selectionState().index.value.get(key) ?? [] : [];
}

/** Fixture ids (as strings) the current selection covers, groups expanded. Reactive. */
export function coveredSelection(): ReadonlySet<string> {
  return selectionState().covered.value;
}

/** Adds (`on`) or removes the target of a select mapping to / from the selection. */
export function applySelect(m: LiveMapping, on: boolean): void {
  const engineStore = useEngineStore();
  const next = withTarget(engineStore.selectedIds, selectTargetIds(m), on, selectionState().index.value);
  // selectedIds is a shallowRef: replace the Set, never mutate it.
  if (next !== engineStore.selectedIds) engineStore.selectedIds = next as Set<SceneId>;
}

/** Toggle: removes the target when it is wholly selected, adds it otherwise. */
export function toggleSelect(m: LiveMapping): void {
  applySelect(m, !isSelectLit(m));
}

/** Empties the selection (no write when it is already empty). */
export function clearSelection(): void {
  const engineStore = useEngineStore();
  if (engineStore.selectedIds.size > 0) engineStore.selectedIds = new Set();
}

/**
 * Feedback color of a select button whose fixtures are selected (toggle on).
 * Red, as on a desk: "these fixtures are in the selection". Hex, so the
 * controller LED path can parse it.
 */
export const SELECT_ACTIVE_COLOR = '#ff1a1a';

/**
 * Color a button shows because of its select action: red while the whole
 * target of one of its select actions is selected, else null (the button's
 * own color applies). Wins over the button's own color, so the selection
 * state is always readable. Reactive.
 */
export function selectFeedbackColor(actions: readonly ButtonAction[] | undefined): string | null {
  for (const a of actions ?? []) {
    if (a.action.type === 'select' && isSelectLit(a.action)) return SELECT_ACTIVE_COLOR;
  }
  return null;
}

/** Whether the whole target of a select mapping is selected. Reactive, memoized per selection. */
export function isSelectLit(m: LiveMapping): boolean {
  const key = selectTargetKey(m);
  if (!key) return false;
  const state = selectionState();
  const memo = state.lit.value;
  let lit = memo.get(key);
  if (lit === undefined) {
    lit = isTargetCovered(state.index.value.get(key), state.covered.value);
    memo.set(key, lit);
  }
  return lit;
}
