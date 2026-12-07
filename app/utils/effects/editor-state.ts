/**
 * Session state of the Steps · Motion · Texture editor as a pure reducer
 * (architecture/effect-editor-implementation-plan.md §4.1, D8; design doc
 * "Interaktionsregeln").
 *
 * Holds the active tab, the single selection, the remembered selection per
 * tab, the tool per layer and the timeline open/closed state with the
 * per-effect "manually closed" flag. No Vue, no Pinia: the Pinia wrapper
 * (`app/stores/effect-editor-store.ts`) only dispatches actions.
 *
 * Invariants enforced by every transition:
 * - Grundgesetz: `selection == null || selection.layer === activeTab`.
 * - At most one element is selected (`selection` is a single value).
 * - The timeline never closes on its own (only `closeTimeline` and closing
 *   the panel — `closeEffect` — close it).
 * - The tab only changes through user actions (`selectTab`, `select`,
 *   `elementCreated`, closing the panel resets it to Steps) — never through
 *   `elementsChanged` / `openEffect`. Switching fixtures with the panel open
 *   goes straight from one `openEffect` to the next and keeps the tab.
 *
 * Element existence: the reducer stays agnostic of the effect model. The
 * caller reports the existing element ids per layer (`elementsChanged`; for
 * steps e.g. the step indices as strings, computed from the chaser
 * `stepsCount` of the edited channels). Counts are `ids.length`; stale
 * (remembered) selections are dropped; growth triggers auto-open (rule 18).
 * `select` only accepts known ids, so callers report ids (e.g. a sync
 * watcher) before rendering clickable elements; `elementCreated` registers
 * its id itself.
 *
 * Phase 5 session parts (plan §4.6):
 * - `selectedGradientStop`: the gradient stop selected on the canvas or in
 *   the panel (shared, index into the step gradient's sorted stops). Reset
 *   whenever the selection changes (another step, tab, effect).
 * - `reassign`: a running Pattern Reassign session (approved UX R / R1):
 *   fixtures clicked in order get ranks 0, 1, 2 … (Shift-click = the same
 *   rank as the previous click). Ends with `finishReassign` (the caller
 *   commits the ranks as one undo step) or `cancelReassign`; dropped
 *   whenever the selection leaves its segment.
 */
import { clickRank } from '~/utils/engine/distribution/order';
import type { EffectLayer } from './types';

// ── Types ─────────────────────────────────────────────────────────────────────

/** All layers in tab order. */
export const EFFECT_LAYERS: readonly EffectLayer[] = ['steps', 'motion', 'texture'];

/** Tools available per layer; 'select' is the default of every layer. */
export interface LayerTools {
  steps: 'select' | 'gradient';
  /** `pulse` is one-shot (it adds a pulse over the whole section and never stays armed). */
  motion: 'select' | 'arrow' | 'point' | 'rotate' | 'pattern' | 'pulse';
  /** Texture tools are one-shot (they add over the whole section and never stay armed). */
  texture: 'select' | 'noise' | 'sparkle' | 'strobe';
}

/** Any tool id of any layer. */
export type ToolId = LayerTools[EffectLayer];

/** One selected element: its layer and its opaque id. */
export interface EditorSelection {
  layer: EffectLayer;
  id: string;
}

/** A running Pattern Reassign session (approved UX R). */
export interface ReassignSession {
  /** The pattern segment being reordered. */
  segmentId: string;
  /** Ranks given so far by fixture id (0-based, as `setPatternRanks` takes them). */
  ranks: Record<string, number>;
  /** Rank the next plain click assigns (0 before the first click). */
  next: number;
}

/** Full editor session state (never persisted, never part of undo — rule 30). */
export interface EditorState {
  /**
   * Panel session (opaque key: category + fixture selection, see
   * `panelSelectionKey`); null while the panel is closed.
   */
  effectId: string | null;
  /** Active tab = layer whose elements are clickable and whose tools show. */
  activeTab: EffectLayer;
  /** The single selection shared by canvas, panel and timeline. */
  selection: EditorSelection | null;
  /** Last selected element id per tab, restored on tab switch (rule 12). */
  rememberedSelection: Record<EffectLayer, string | null>;
  /** Active tool per layer (rule 14). */
  tool: { [L in EffectLayer]: LayerTools[L] };
  /** Whether the timeline overlay is open. */
  timelineOpen: boolean;
  /** Effects whose timeline the user closed with × in this session (D8). */
  manuallyClosed: Record<string, true>;
  /** Last known element ids per layer of the shown effect. */
  elements: Record<EffectLayer, string[]>;
  /** Selected stop of the selected step's gradient (shared canvas ↔ panel), or null. */
  selectedGradientStop: number | null;
  /** Running Reassign session, or null. */
  reassign: ReassignSession | null;
}

/** Element ids per layer, as reported by the caller. */
export type LayerElementIds = Record<EffectLayer, string[]>;

/** Every transition of the editor state. */
export type EditorAction =
  | { type: 'selectTab'; tab: EffectLayer }
  | { type: 'select'; layer: EffectLayer; id: string }
  | { type: 'clearSelection' }
  | { [L in EffectLayer]: { type: 'setTool'; layer: L; tool: LayerTools[L] } }[EffectLayer]
  | { type: 'elementCreated'; layer: EffectLayer; id: string }
  | { type: 'closeTimeline' }
  | { type: 'openTimeline' }
  | { type: 'openEffect'; effectId: string; ids: LayerElementIds }
  | { type: 'closeEffect' }
  | { type: 'elementsChanged'; ids: LayerElementIds }
  | { type: 'setGradientStop'; index: number | null }
  | { type: 'startReassign'; segmentId: string }
  | { type: 'assignRank'; fixtureId: string | number; shift: boolean }
  | { type: 'endReassign' };

// ── Construction ──────────────────────────────────────────────────────────────

/** Empty id lists for every layer. */
export function emptyElementIds(): LayerElementIds {
  return { steps: [], motion: [], texture: [] };
}

/** Every layer's tool set back to 'select'. */
function defaultTools(): EditorState['tool'] {
  return { steps: 'select', motion: 'select', texture: 'select' };
}

/** No remembered selection on any tab. */
function emptyRemembered(): EditorState['rememberedSelection'] {
  return { steps: null, motion: null, texture: null };
}

/** Initial state: no effect, Steps tab, nothing selected, timeline closed. */
export function createEditorState(): EditorState {
  return {
    effectId: null,
    activeTab: 'steps',
    selection: null,
    rememberedSelection: emptyRemembered(),
    tool: defaultTools(),
    timelineOpen: false,
    manuallyClosed: {},
    elements: emptyElementIds(),
    selectedGradientStop: null,
    reassign: null,
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Whether auto-open is allowed for the shown effect (rules 18–20). */
function mayAutoOpen(state: EditorState): boolean {
  return state.effectId !== null && !state.manuallyClosed[state.effectId];
}

/** Rule 19: open when the active tab's layer already has ≥ 2 elements. */
function autoOpenForActiveTab(state: EditorState): EditorState {
  if (state.timelineOpen || !mayAutoOpen(state)) return state;
  if (state.elements[state.activeTab].length < 2) return state;
  return { ...state, timelineOpen: true };
}

/**
 * Switches to `tab` (user action only) and restores its remembered selection
 * (rule 12), then applies rule 19.
 */
function switchTab(state: EditorState, tab: EffectLayer): EditorState {
  const remembered = state.rememberedSelection[tab];
  const selection = remembered !== null ? { layer: tab, id: remembered } : null;
  return autoOpenForActiveTab({ ...state, activeTab: tab, selection });
}

/** Selects `id` on `layer`, switching the tab in the same step (rule 2). */
function selectElement(state: EditorState, layer: EffectLayer, id: string): EditorState {
  const switched = layer === state.activeTab ? state : switchTab(state, layer);
  return {
    ...switched,
    selection: { layer, id },
    rememberedSelection: { ...switched.rememberedSelection, [layer]: id },
  };
}

/**
 * Replaces the known element ids: drops selections and remembered selections
 * whose element vanished, and auto-opens the timeline when any layer crosses
 * from fewer than two to two or more elements (rule 18). The threshold
 * crossing (not just 1 → 2) also covers 0 → 2 in one change, e.g. an agent
 * adding two segments at once. Never closes the timeline, never changes the tab.
 */
function applyElementIds(state: EditorState, ids: LayerElementIds): EditorState {
  const elements: LayerElementIds = {
    steps: [...ids.steps],
    motion: [...ids.motion],
    texture: [...ids.texture],
  };

  // Drop remembered selections pointing at vanished elements.
  const rememberedSelection = { ...state.rememberedSelection };
  for (const layer of EFFECT_LAYERS) {
    const id = rememberedSelection[layer];
    if (id !== null && !elements[layer].includes(id)) rememberedSelection[layer] = null;
  }

  // Drop the selection when its element vanished (tab stays).
  const selection = state.selection && elements[state.selection.layer].includes(state.selection.id)
    ? state.selection
    : null;

  // Rule 18: a layer grows across the two-element threshold.
  const grew = EFFECT_LAYERS.some((layer) =>
    state.elements[layer].length < 2 && elements[layer].length >= 2,
  );
  const timelineOpen = state.timelineOpen || (grew && mayAutoOpen(state));

  return { ...state, elements, rememberedSelection, selection, timelineOpen };
}

// ── Reducer ───────────────────────────────────────────────────────────────────

/** Whether two selections name the same element. */
function sameSelection(a: EditorSelection | null, b: EditorSelection | null): boolean {
  return a === b || (!!a && !!b && a.layer === b.layer && a.id === b.id);
}

/**
 * Pure transition function; never mutates `state`. After every transition
 * the Phase 5 session parts follow the selection: another selection drops
 * the selected gradient stop, and a Reassign session ends when its segment
 * is no longer the selection.
 */
export function reduceEditorState(state: EditorState, action: EditorAction): EditorState {
  const next = transition(state, action);
  if (next === state) return state;
  let out = next;
  if (out.selectedGradientStop !== null && (!sameSelection(state.selection, out.selection) || state.effectId !== out.effectId)) {
    out = { ...out, selectedGradientStop: null };
  }
  const session = out.reassign;
  if (session && (out.selection?.layer !== 'motion' || out.selection.id !== session.segmentId || state.effectId !== out.effectId)) {
    out = { ...out, reassign: null };
  }
  return out;
}

/** The transition itself (see `reduceEditorState`). */
function transition(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'selectTab':
      // Rule 12 + 19; re-selecting the active tab is a no-op.
      if (action.tab === state.activeTab) return state;
      return switchTab(state, action.tab);

    case 'select':
      // Rules 1–5: one click switches tab (if needed) and selects. Only
      // known elements of a shown effect are selectable, so a selection
      // never points at nothing (callers report ids before they render them).
      if (state.effectId === null || !state.elements[action.layer].includes(action.id)) return state;
      return selectElement(state, action.layer, action.id);

    case 'clearSelection':
      // Rules 6/7 (empty click, Esc): tab, timeline and panel stay.
      if (state.selection === null) return state;
      return {
        ...state,
        selection: null,
        rememberedSelection: { ...state.rememberedSelection, [state.selection.layer]: null },
      };

    case 'setTool':
      // Rule 14: the tool stays active until it created an element.
      return { ...state, tool: { ...state.tool, [action.layer]: action.tool } };

    case 'elementCreated': {
      // Elements only exist inside a shown effect.
      if (state.effectId === null) return state;
      // Rule 14: fall back to 'select' and select the new element. The id is
      // registered right away so a later `elementsChanged` sees it as known.
      const known = state.elements[action.layer].includes(action.id);
      const withId = known
        ? state
        : applyElementIds(state, {
          ...state.elements,
          [action.layer]: [...state.elements[action.layer], action.id],
        });
      const selected = selectElement(withId, action.layer, action.id);
      return { ...selected, tool: { ...selected.tool, [action.layer]: 'select' } };
    }

    case 'closeTimeline':
      // Rule 20: × closes and marks the shown effect as manually closed.
      return {
        ...state,
        timelineOpen: false,
        manuallyClosed: state.effectId === null
          ? state.manuallyClosed
          : { ...state.manuallyClosed, [state.effectId]: true },
      };

    case 'openTimeline': {
      // Rule 21: the button opens and clears the mark.
      const manuallyClosed = { ...state.manuallyClosed };
      if (state.effectId !== null) delete manuallyClosed[state.effectId];
      return { ...state, timelineOpen: true, manuallyClosed };
    }

    case 'openEffect': {
      // Another session (fixture selection) starts without selection or
      // memory; the tab is kept (the user stays in the layer they were
      // working on). Exception: a selected motion segment / texture that the
      // new selection still shows stays selected — member mode adds the
      // clicked fixture to the selection and keeps its focused effect.
      // Reopening the same session keeps selection + memory, pruned by the
      // new ids.
      const sameSession = action.effectId === state.effectId;
      const sel = state.selection;
      const carried = !sameSession && sel && sel.layer !== 'steps' && action.ids[sel.layer].includes(sel.id) ? sel : null;
      const base: EditorState = sameSession
        ? { ...state }
        : carried
          ? {
            ...state,
            effectId: action.effectId,
            rememberedSelection: { ...emptyRemembered(), [carried.layer]: carried.id },
            elements: emptyElementIds(),
          }
          : {
            ...state,
            effectId: action.effectId,
            selection: null,
            rememberedSelection: emptyRemembered(),
            tool: defaultTools(),
            elements: emptyElementIds(),
          };
      // Opening is not "growth": rule 19 decides, not rule 18.
      const pruned = applyElementIds({ ...base, elements: action.ids }, action.ids);
      return autoOpenForActiveTab(pruned);
    }

    case 'closeEffect':
      // The panel closed: the next opening starts fresh on the Steps tab with
      // the timeline closed (rule 19 re-opens it when Steps has ≥ 2 steps).
      // Not a manual close, so `manuallyClosed` is left untouched.
      return {
        ...state,
        effectId: null,
        activeTab: 'steps',
        timelineOpen: false,
        selection: null,
        rememberedSelection: emptyRemembered(),
        tool: defaultTools(),
        elements: emptyElementIds(),
      };

    case 'elementsChanged':
      // Without a shown effect there is nothing to track.
      if (state.effectId === null) return state;
      return applyElementIds(state, action.ids);

    case 'setGradientStop':
      // Only a selected step has gradient stops.
      if (action.index !== null && state.selection?.layer !== 'steps') return state;
      if (action.index === state.selectedGradientStop) return state;
      return { ...state, selectedGradientStop: action.index };

    case 'startReassign':
      // Starts on a known motion segment and selects it (the session lives
      // on the selected segment).
      if (state.effectId === null || !state.elements.motion.includes(action.segmentId)) return state;
      return {
        ...selectElement(state, 'motion', action.segmentId),
        reassign: { segmentId: action.segmentId, ranks: {}, next: 0 },
      };

    case 'assignRank': {
      // Click = next rank, Shift-click = the previous click's rank (R1).
      const session = state.reassign;
      if (!session) return state;
      const last = session.next > 0 ? session.next - 1 : null;
      const res = clickRank(session.ranks, action.fixtureId, action.shift, last);
      return { ...state, reassign: { ...session, ranks: res.ranks, next: (res.last ?? 0) + 1 } };
    }

    case 'endReassign':
      if (!state.reassign) return state;
      return { ...state, reassign: null };
  }
}

// ── Selectors ─────────────────────────────────────────────────────────────────

/** Ranks of the running Reassign session as 1-based canvas numbers (empty without a session). */
export function reassignNumbers(state: EditorState): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, r] of Object.entries(state.reassign?.ranks ?? {})) out[id] = r + 1;
  return out;
}

/** Rule 13: fixtures are only selectable in the Steps tab. */
export function isFixtureSelectable(state: EditorState): boolean {
  return state.activeTab === 'steps';
}

/** Rule 5: canvas effect elements are clickable only on the active tab's layer. */
export function isLayerClickable(state: EditorState, layer: EffectLayer): boolean {
  return state.activeTab === layer;
}

/** Tool of the active tab (drives the canvas toolbar, rule 12). */
export function activeTool(state: EditorState): ToolId {
  return state.tool[state.activeTab];
}

/** Element count per layer of the shown effect. */
export function elementCounts(state: EditorState): Record<EffectLayer, number> {
  return {
    steps: state.elements.steps.length,
    motion: state.elements.motion.length,
    texture: state.elements.texture.length,
  };
}

/** Rule 21: the timeline button shows when an effect is open and the timeline is closed. */
export function isTimelineButtonVisible(state: EditorState): boolean {
  return state.effectId !== null && !state.timelineOpen;
}
