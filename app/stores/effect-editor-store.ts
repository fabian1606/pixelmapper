/**
 * Thin Pinia wrapper around the pure editor reducer
 * (`app/utils/effects/editor-state.ts`, plan §4.1 / D8).
 *
 * Session only: nothing is persisted, nothing goes through history — tab
 * switches, selection and opening/closing the timeline are no undo steps
 * (rule 30). Every method dispatches exactly one action.
 *
 * Phase 5 (plan §4.6), shared by canvas and panel:
 * - `selectedGradientStop` / `setGradientStop(i | null)`: the selected stop
 *   of the selected step's gradient (index into its sorted stops). Reset on
 *   every selection change (other step, tab, effect) and when the panel's
 *   fixture selection changes.
 * - `reassign` / `startReassign(segmentId)` / `assignRank(fixtureId, shift)`
 *   / `finishReassign()` / `cancelReassign()`: the Pattern Reassign session
 *   (approved UX R). The panel's Reassign button starts it (the segment gets
 *   selected), canvas clicks assign ranks (0-based; Shift = same rank as the
 *   previous click), `finishReassign` ends it and returns the ranks for the
 *   caller to commit with `setPatternRanks` as one undo step. A selection
 *   leaving the segment ends the session without a commit.
 */
import { defineStore } from 'pinia';
import { computed, shallowRef } from 'vue';
import {
  activeTool as selectActiveTool,
  createEditorState,
  elementCounts,
  isFixtureSelectable as selectFixtureSelectable,
  isTimelineButtonVisible as selectTimelineButtonVisible,
  reduceEditorState,
} from '~/utils/effects/editor-state';
import type { EditorAction, EditorState, LayerElementIds, LayerTools } from '~/utils/effects/editor-state';
import type { Effect, EffectLayer } from '~/utils/effects/types';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Fixture } from '~/utils/engine/core/fixture';

export const useEffectEditorStore = defineStore('effect-editor', () => {
  /** Whole editor state; replaced (never mutated) by the reducer. */
  const state = shallowRef<EditorState>(createEditorState());

  /** Applies one action through the reducer. */
  function dispatch(action: EditorAction) {
    state.value = reduceEditorState(state.value, action);
  }

  // ── Panel context (outside the reducer) ─────────────────────────────────────
  // The properties panel (FixturePropertiesSidebar) owns which category is open
  // and which fixtures are edited; it mirrors both here so `useActiveEffect`
  // (panel tabs, canvas overlay, timeline) can read them without props.

  /** Category the panel shows, or null while the panel is closed. */
  const panelCategory = shallowRef<ChannelCategoryKey | null>(null);
  /** Fixtures the panel edits (the resolved fixture selection). */
  const panelFixtures = shallowRef<Fixture[]>([]);

  /** Called by the panel whenever its category or fixture selection changes. */
  function setPanelContext(category: ChannelCategoryKey | null, fixtures: Fixture[]) {
    // Another fixture selection: the selected gradient stop no longer applies.
    const ids = (list: Fixture[]) => list.map(f => String(f.id)).join('\u0000');
    if (ids(fixtures) !== ids(panelFixtures.value)) dispatch({ type: 'setGradientStop', index: null });
    panelCategory.value = category;
    panelFixtures.value = fixtures;
  }

  // ── Timeline snapping (outside the reducer) ─────────────────────────────────

  /** Timeline drags snap to the ruler grid and element edges (header magnet). */
  const timelineSnap = shallowRef(true);

  /** Header magnet: switches timeline snapping on/off. */
  function toggleTimelineSnap() {
    timelineSnap.value = !timelineSnap.value;
  }

  // ── Timeline height (outside the reducer) ───────────────────────────────────

  /** Height the user dragged the timeline to (px); null = the default (a third of the canvas). */
  const timelineHeight = shallowRef<number | null>(null);

  /** Keeps a dragged timeline height for the session. */
  function setTimelineHeight(px: number | null) {
    timelineHeight.value = px;
  }

  // ── All channels (outside the reducer) ──────────────────────────────────────

  /** Timeline header toggle: show every channel category of the selection, not only the panel's. */
  const allChannels = shallowRef(false);

  /** Switches "all channels" on/off. */
  function toggleAllChannels() {
    allChannels.value = !allChannels.value;
  }

  /** What the timeline asks the panel to open: a category, then a tab or an element. */
  interface CategoryRequest {
    category: ChannelCategoryKey;
    /** Element to select once the category's session is open (switches the tab). */
    select?: { layer: EffectLayer; id: string };
    /** Tab to switch to when nothing is selected. */
    tab?: EffectLayer;
  }

  /**
   * Pending request from the timeline (a press in another category). The
   * properties panel opens the category; `useActiveEffectSync` applies the
   * selection / tab once the new session is open and clears the request.
   */
  const categoryRequest = shallowRef<CategoryRequest | null>(null);

  /** Asks the panel to open `category` (then select / switch tab). */
  function requestCategory(category: ChannelCategoryKey, then: Omit<CategoryRequest, 'category'> = {}) {
    categoryRequest.value = { category, ...then };
  }

  /** Drops the request (applied or obsolete). */
  function clearCategoryRequest() {
    categoryRequest.value = null;
  }

  // ── Assign mode (outside the reducer) ───────────────────────────────────────

  /**
   * Assign mode of the timeline (header button next to the magnet): canvas
   * clicks add fixtures to / remove them from the focused effect
   * (`use-effect-membership.ts`). Session only; ends with Esc, a tab switch,
   * closing the panel or when no effect can be assigned to.
   */
  const assigning = shallowRef(false);

  /** Switches assign mode on/off. */
  function setAssigning(on: boolean) {
    assigning.value = on;
  }

  /**
   * Per effect id: the effect each fixture came from when assign mode added
   * it, so removing it puts it back there (`assignMembers`). Session data,
   * not reactive; kept when the mode ends so a later removal still works.
   */
  const assignOrigins = new Map<string, Map<string | number, Effect>>();

  // ── Getters ────────────────────────────────────────────────────────────────

  /** Panel session key (category + fixture selection), or null while the panel is closed. */
  const effectId = computed(() => state.value.effectId);
  /** Active tab / layer. */
  const activeTab = computed(() => state.value.activeTab);
  /** Single selection, or null. */
  const selection = computed(() => state.value.selection);
  /** Tool per layer. */
  const tools = computed(() => state.value.tool);
  /** Tool of the active tab. */
  const activeTool = computed(() => selectActiveTool(state.value));
  /** Whether the timeline overlay is open. */
  const timelineOpen = computed(() => state.value.timelineOpen);
  /** Whether the floating timeline button shows (rule 21). */
  const timelineButtonVisible = computed(() => selectTimelineButtonVisible(state.value));
  /** Whether fixtures may be selected on the canvas (rule 13). */
  const fixtureSelectable = computed(() => selectFixtureSelectable(state.value));
  /** Element count per layer of the shown effect. */
  const counts = computed(() => elementCounts(state.value));
  /** Selected stop of the selected step's gradient, or null. */
  const selectedGradientStop = computed(() => state.value.selectedGradientStop);
  /** Running Reassign session, or null. */
  const reassign = computed(() => state.value.reassign);

  // ── Actions ────────────────────────────────────────────────────────────────

  /** Switches the tab and restores its remembered selection (rule 12). */
  function selectTab(tab: EffectLayer) {
    // Assign mode belongs to the layer it was started on.
    if (tab !== state.value.activeTab) assigning.value = false;
    dispatch({ type: 'selectTab', tab });
  }

  /** Selects an element; switches the tab in the same step (rule 2). */
  function select(layer: EffectLayer, id: string) {
    dispatch({ type: 'select', layer, id });
  }

  /** Clears the selection; the tab stays (rules 6, 7). */
  function clearSelection() {
    dispatch({ type: 'clearSelection' });
  }

  /** Activates a tool of a layer (rule 14). */
  function setTool<L extends EffectLayer>(layer: L, tool: LayerTools[L]) {
    dispatch({ type: 'setTool', layer, tool } as EditorAction);
  }

  /** A tool created an element: back to 'select', new element selected (rule 14). */
  function elementCreated(layer: EffectLayer, id: string) {
    dispatch({ type: 'elementCreated', layer, id });
  }

  /** × in the timeline: closes and marks the effect as manually closed (rule 20). */
  function closeTimeline() {
    dispatch({ type: 'closeTimeline' });
  }

  /** Timeline button: opens and clears the mark (rule 21). */
  function openTimeline() {
    dispatch({ type: 'openTimeline' });
  }

  /** Shows an effect with its current element ids (rule 19). */
  function openEffect(id: string, ids: LayerElementIds) {
    dispatch({ type: 'openEffect', effectId: id, ids });
  }

  /** Shows no effect. */
  function closeEffect() {
    assigning.value = false;
    dispatch({ type: 'closeEffect' });
  }

  /** Reports the current element ids of the shown effect (rule 18, pruning). */
  function elementsChanged(ids: LayerElementIds) {
    dispatch({ type: 'elementsChanged', ids });
  }

  // ── Phase 5: gradient stop, Reassign ─────────────────────────────────────

  /** Selects a stop of the selected step's gradient (null = none). */
  function setGradientStop(index: number | null) {
    dispatch({ type: 'setGradientStop', index });
  }

  /** Starts a Reassign session on a pattern segment (selects it). */
  function startReassign(segmentId: string) {
    dispatch({ type: 'startReassign', segmentId });
  }

  /** A fixture clicked during the session: next rank, or the previous rank with Shift. */
  function assignRank(fixtureId: string | number, shift: boolean) {
    dispatch({ type: 'assignRank', fixtureId, shift });
  }

  /** Ends the session; returns its ranks (commit them as one undo step), null without one. */
  function finishReassign(): Record<string, number> | null {
    const ranks = state.value.reassign ? { ...state.value.reassign.ranks } : null;
    dispatch({ type: 'endReassign' });
    return ranks;
  }

  /** Ends the session without returning ranks. */
  function cancelReassign() {
    dispatch({ type: 'endReassign' });
  }

  return {
    state,
    effectId,
    activeTab,
    selection,
    tools,
    activeTool,
    timelineOpen,
    timelineButtonVisible,
    fixtureSelectable,
    counts,
    selectTab,
    select,
    clearSelection,
    setTool,
    elementCreated,
    closeTimeline,
    openTimeline,
    openEffect,
    closeEffect,
    elementsChanged,
    panelCategory,
    panelFixtures,
    setPanelContext,
    timelineSnap,
    toggleTimelineSnap,
    assigning,
    setAssigning,
    assignOrigins,
    allChannels,
    toggleAllChannels,
    timelineHeight,
    setTimelineHeight,
    categoryRequest,
    requestCategory,
    clearCategoryRequest,
    selectedGradientStop,
    reassign,
    setGradientStop,
    startReassign,
    assignRank,
    finishReassign,
    cancelReassign,
  };
});
