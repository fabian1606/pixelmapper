/**
 * Editor session reducer (plan §4.1, D8; design doc "Interaktionsregeln").
 *
 * One test per reducer-level "Darf nie passieren" item plus the rules it
 * implements. Not reducer-level and therefore not covered here: "rendering
 * depends on the active tab" (engine), "adding an element changes the
 * section length" (effect model / commands), "the timeline moves or shrinks
 * the canvas" (layout).
 */
import { describe, expect, it } from 'vitest';
import {
  EFFECT_LAYERS,
  createEditorState,
  emptyElementIds,
  isFixtureSelectable,
  isTimelineButtonVisible,
  reassignNumbers,
  reduceEditorState,
} from './editor-state';
import type { EditorAction, EditorState, LayerElementIds } from './editor-state';

/** Applies actions in order. */
function run(state: EditorState, ...actions: EditorAction[]): EditorState {
  return actions.reduce(reduceEditorState, state);
}

/** Element ids per layer, with defaults of no elements. */
function ids(partial: Partial<LayerElementIds> = {}): LayerElementIds {
  return { ...emptyElementIds(), ...partial };
}

/** State with effect `fx` opened, one step and the given elements. */
function opened(partial: Partial<LayerElementIds> = {}, effectId = 'fx'): EditorState {
  return run(createEditorState(), { type: 'openEffect', effectId, ids: ids({ steps: ['s0'], ...partial }) });
}

/** Grundgesetz check. */
function holdsGrundgesetz(state: EditorState): boolean {
  return state.selection === null || state.selection.layer === state.activeTab;
}

// ── Darf nie passieren ────────────────────────────────────────────────────────

describe('never happens', () => {
  it('a selected element does not belong to the active tab\'s layer', () => {
    let s = opened({ motion: ['m1'], texture: ['t1'] });
    s = run(s, { type: 'select', layer: 'motion', id: 'm1' });
    expect(s.activeTab).toBe('motion');
    s = run(s, { type: 'selectTab', tab: 'texture' });
    expect(holdsGrundgesetz(s)).toBe(true);
    expect(s.selection).toBeNull();
    s = run(s, { type: 'elementCreated', layer: 'steps', id: 's1' });
    expect(s.activeTab).toBe('steps');
    expect(s.selection).toEqual({ layer: 'steps', id: 's1' });
  });

  it('more than one element is selected at the same time', () => {
    let s = opened({ motion: ['m1', 'm2'] });
    s = run(s, { type: 'select', layer: 'motion', id: 'm1' }, { type: 'select', layer: 'motion', id: 'm2' });
    expect(s.selection).toEqual({ layer: 'motion', id: 'm2' });
    s = run(s, { type: 'select', layer: 'steps', id: 's0' });
    // Only one selection exists; the motion one is merely remembered for its tab.
    expect(s.selection).toEqual({ layer: 'steps', id: 's0' });
  });

  describe('the timeline opens automatically after the user closed it for this effect', () => {
    /** Effect with two steps, timeline auto-opened, then closed with ×. */
    function closedByUser(): EditorState {
      const s = run(opened(), { type: 'elementsChanged', ids: ids({ steps: ['s0', 's1'] }) });
      expect(s.timelineOpen).toBe(true);
      return run(s, { type: 'closeTimeline' });
    }

    it('not on a third element', () => {
      const s = run(closedByUser(), { type: 'elementsChanged', ids: ids({ steps: ['s0', 's1', 's2'] }) });
      expect(s.timelineOpen).toBe(false);
    });

    it('not when another layer grows to two', () => {
      const s = run(closedByUser(), { type: 'elementsChanged', ids: ids({ steps: ['s0', 's1'], motion: ['m1', 'm2'] }) });
      expect(s.timelineOpen).toBe(false);
    });

    it('not on a tab switch', () => {
      let s = run(closedByUser(), { type: 'elementsChanged', ids: ids({ steps: ['s0', 's1'], motion: ['m1', 'm2'] }) });
      s = run(s, { type: 'selectTab', tab: 'motion' }, { type: 'selectTab', tab: 'steps' });
      expect(s.timelineOpen).toBe(false);
    });

    it('not when reopening the effect', () => {
      let s = closedByUser();
      s = run(s, { type: 'closeEffect' });
      s = run(s, { type: 'openEffect', effectId: 'other', ids: ids({ steps: ['a'] }) });
      s = run(s, { type: 'openEffect', effectId: 'fx', ids: ids({ steps: ['s0', 's1'] }) });
      expect(s.timelineOpen).toBe(false);
    });

    it('not when selecting an element on another tab', () => {
      let s = run(closedByUser(), { type: 'elementsChanged', ids: ids({ steps: ['s0', 's1'], motion: ['m1', 'm2'] }) });
      s = run(s, { type: 'select', layer: 'motion', id: 'm1' });
      expect(s.timelineOpen).toBe(false);
    });
  });

  describe('the timeline closes or the tab changes without a user click', () => {
    /** Open timeline on the Motion tab with a selected segment. */
    function openOnMotion(): EditorState {
      const s = run(
        opened({ motion: ['m1', 'm2'] }),
        { type: 'select', layer: 'motion', id: 'm1' },
      );
      expect(s.timelineOpen).toBe(true);
      expect(s.activeTab).toBe('motion');
      return s;
    }

    it('elementsChanged neither closes the timeline nor changes the tab', () => {
      const s = run(openOnMotion(), { type: 'elementsChanged', ids: ids({ steps: ['s0'] }) });
      expect(s.timelineOpen).toBe(true);
      expect(s.activeTab).toBe('motion');
      // The selected segment vanished: selection drops, tab stays.
      expect(s.selection).toBeNull();
    });

    it('openEffect neither closes the timeline nor changes the tab', () => {
      const s = run(openOnMotion(), { type: 'openEffect', effectId: 'other', ids: ids({ steps: ['a'] }) });
      expect(s.timelineOpen).toBe(true);
      expect(s.activeTab).toBe('motion');
    });

    it('closeEffect (panel closed) resets to the Steps tab with the timeline closed', () => {
      const s = run(openOnMotion(), { type: 'closeEffect' });
      expect(s.timelineOpen).toBe(false);
      expect(s.activeTab).toBe('steps');
    });

    it('reopening after closeEffect starts on Steps and auto-opens only with ≥ 2 steps', () => {
      let s = run(openOnMotion(), { type: 'closeEffect' });
      s = run(s, { type: 'openEffect', effectId: 'other', ids: ids({ steps: ['0'], motion: ['m1', 'm2'] }) });
      expect(s.activeTab).toBe('steps');
      expect(s.timelineOpen).toBe(false);
      s = run(s, { type: 'elementsChanged', ids: ids({ steps: ['0', '1'], motion: ['m1', 'm2'] }) });
      expect(s.timelineOpen).toBe(true);
    });

    it('switching straight to another effect keeps the tab (fixture to fixture)', () => {
      const s = run(openOnMotion(), { type: 'openEffect', effectId: 'other', ids: ids({ motion: ['m9'] }) });
      expect(s.activeTab).toBe('motion');
    });

    it('clearSelection (Esc) and deselect do not close the timeline or change the tab (rule 7)', () => {
      const s = run(openOnMotion(), { type: 'clearSelection' });
      expect(s.timelineOpen).toBe(true);
      expect(s.activeTab).toBe('motion');
      expect(s.effectId).toBe('fx');
    });

    it('setTool does not change the tab', () => {
      const s = run(openOnMotion(), { type: 'setTool', layer: 'steps', tool: 'gradient' });
      expect(s.activeTab).toBe('motion');
    });
  });

  it('a click on a greyed element does nothing or needs a second click', () => {
    let s = opened({ steps: ['s0', 's1'], motion: ['m1'] });
    s = run(s, { type: 'selectTab', tab: 'motion' });
    // One action: tab switch + selection.
    s = run(s, { type: 'select', layer: 'steps', id: 's1' });
    expect(s.activeTab).toBe('steps');
    expect(s.selection).toEqual({ layer: 'steps', id: 's1' });
  });

  it('a fixture is selected in the Motion or Texture tab', () => {
    let s = opened();
    expect(isFixtureSelectable(s)).toBe(true);
    s = run(s, { type: 'selectTab', tab: 'motion' });
    expect(isFixtureSelectable(s)).toBe(false);
    s = run(s, { type: 'selectTab', tab: 'texture' });
    expect(isFixtureSelectable(s)).toBe(false);
  });
});

// ── Grundgesetz (property-style) ──────────────────────────────────────────────

describe('Grundgesetz', () => {
  /** Small deterministic PRNG (mulberry32). */
  function prng(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Random action from a small id / effect pool. */
  function randomAction(rand: () => number): EditorAction {
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
    const layer = pick(EFFECT_LAYERS);
    const id = pick(['a', 'b', 'c']);
    const randomIds = (): LayerElementIds => ({
      steps: ['a', 'b', 'c'].slice(0, 1 + Math.floor(rand() * 3)),
      motion: ['a', 'b', 'c'].slice(0, Math.floor(rand() * 4)),
      texture: ['a', 'b', 'c'].slice(0, Math.floor(rand() * 4)),
    });
    switch (Math.floor(rand() * 10)) {
      case 0: return { type: 'selectTab', tab: layer };
      case 1: return { type: 'select', layer, id };
      case 2: return { type: 'clearSelection' };
      case 3: return { type: 'setTool', layer: 'motion', tool: 'arrow' };
      case 4: return { type: 'elementCreated', layer, id: `${id}${Math.floor(rand() * 3)}` };
      case 5: return { type: 'closeTimeline' };
      case 6: return { type: 'openTimeline' };
      case 7: return { type: 'openEffect', effectId: pick(['fx1', 'fx2']), ids: randomIds() };
      case 8: return { type: 'closeEffect' };
      default: return { type: 'elementsChanged', ids: randomIds() };
    }
  }

  it('random action sequences never violate selection == null || selection.layer === activeTab', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = prng(seed);
      let s = createEditorState();
      for (let i = 0; i < 100; i++) {
        const action = randomAction(rand);
        const next = reduceEditorState(s, action);
        expect(holdsGrundgesetz(next), `seed ${seed}, step ${i}, ${JSON.stringify(action)}`).toBe(true);
        // Never auto-closed: only × (closeTimeline) or closing the panel (closeEffect) turn it off.
        if (s.timelineOpen && !next.timelineOpen) expect(['closeTimeline', 'closeEffect']).toContain(action.type);
        // Tab changes only through user actions (closing the panel resets it to Steps).
        if (s.activeTab !== next.activeTab) {
          expect(['selectTab', 'select', 'elementCreated', 'closeEffect']).toContain(action.type);
        }
        // A selection always points at a known element of a shown effect.
        if (next.selection) {
          expect(next.effectId).not.toBeNull();
          expect(next.elements[next.selection.layer]).toContain(next.selection.id);
        }
        s = next;
      }
    }
  });
});

// ── Rules ─────────────────────────────────────────────────────────────────────

describe('rule 12: tab switch restores the remembered selection', () => {
  it('restores per tab', () => {
    let s = opened({ motion: ['m1'], texture: ['t1'] });
    s = run(
      s,
      { type: 'select', layer: 'motion', id: 'm1' },
      { type: 'select', layer: 'texture', id: 't1' },
      { type: 'selectTab', tab: 'motion' },
    );
    expect(s.selection).toEqual({ layer: 'motion', id: 'm1' });
    s = run(s, { type: 'selectTab', tab: 'steps' });
    expect(s.selection).toBeNull();
    s = run(s, { type: 'selectTab', tab: 'texture' });
    expect(s.selection).toEqual({ layer: 'texture', id: 't1' });
  });

  it('deselecting clears that tab\'s memory', () => {
    let s = opened({ motion: ['m1'] });
    s = run(
      s,
      { type: 'select', layer: 'motion', id: 'm1' },
      { type: 'clearSelection' },
      { type: 'selectTab', tab: 'steps' },
      { type: 'selectTab', tab: 'motion' },
    );
    expect(s.selection).toBeNull();
  });

  it('drops a remembered selection whose element vanished', () => {
    let s = opened({ motion: ['m1'] });
    s = run(
      s,
      { type: 'select', layer: 'motion', id: 'm1' },
      { type: 'selectTab', tab: 'steps' },
      { type: 'elementsChanged', ids: ids({ steps: ['s0'] }) },
      { type: 'selectTab', tab: 'motion' },
    );
    expect(s.selection).toBeNull();
  });

  it('opening a different session forgets selections and keeps the tab', () => {
    let s = run(opened({ motion: ['m1'] }), { type: 'select', layer: 'motion', id: 'm1' });
    s = run(s, { type: 'openEffect', effectId: 'fx2', ids: ids({ steps: ['s0'], motion: ['m2'] }) });
    expect(s.activeTab).toBe('motion');
    expect(s.selection).toBeNull();
    expect(s.rememberedSelection.motion).toBeNull();
  });

  it('reopening the same effect keeps an existing selection', () => {
    let s = run(opened({ motion: ['m1'] }), { type: 'select', layer: 'motion', id: 'm1' });
    s = run(s, { type: 'openEffect', effectId: 'fx', ids: ids({ steps: ['s0'], motion: ['m1'] }) });
    expect(s.selection).toEqual({ layer: 'motion', id: 'm1' });
  });
});

describe('rule 14: tool stays active until it created an element', () => {
  it('falls back to select and selects the new element', () => {
    let s = run(opened(), { type: 'selectTab', tab: 'motion' }, { type: 'setTool', layer: 'motion', tool: 'arrow' });
    expect(s.tool.motion).toBe('arrow');
    s = run(s, { type: 'clearSelection' }, { type: 'selectTab', tab: 'steps' }, { type: 'selectTab', tab: 'motion' });
    expect(s.tool.motion).toBe('arrow');
    s = run(s, { type: 'elementCreated', layer: 'motion', id: 'm1' });
    expect(s.tool.motion).toBe('select');
    expect(s.selection).toEqual({ layer: 'motion', id: 'm1' });
    // A following elementsChanged with the new id keeps the selection.
    s = run(s, { type: 'elementsChanged', ids: ids({ steps: ['s0'], motion: ['m1'] }) });
    expect(s.selection).toEqual({ layer: 'motion', id: 'm1' });
  });

  it('a created second element auto-opens the timeline', () => {
    const s = run(opened({ motion: ['m1'] }), { type: 'elementCreated', layer: 'motion', id: 'm2' });
    expect(s.timelineOpen).toBe(true);
  });
});

describe('rules 18–22: timeline open/close', () => {
  it('18: opens when a layer grows from one to two elements', () => {
    let s = opened();
    expect(s.timelineOpen).toBe(false);
    s = run(s, { type: 'elementsChanged', ids: ids({ steps: ['s0', 's1'] }) });
    expect(s.timelineOpen).toBe(true);
  });

  it('18: also when a non-active layer grows', () => {
    const s = run(opened({ texture: ['t1'] }), { type: 'elementsChanged', ids: ids({ steps: ['s0'], texture: ['t1', 't2'] }) });
    expect(s.activeTab).toBe('steps');
    expect(s.timelineOpen).toBe(true);
  });

  it('18: does not open on one element', () => {
    const s = run(opened(), { type: 'elementsChanged', ids: ids({ steps: ['s0'], motion: ['m1'] }) });
    expect(s.timelineOpen).toBe(false);
  });

  it('19: opening an effect whose active layer has two elements opens it', () => {
    expect(opened({ steps: ['s0', 's1'] }).timelineOpen).toBe(true);
    expect(opened({ motion: ['m1', 'm2'] }).timelineOpen).toBe(false);
  });

  it('19: switching to a tab whose layer has two elements opens it', () => {
    let s = opened({ motion: ['m1', 'm2'] });
    expect(s.timelineOpen).toBe(false);
    s = run(s, { type: 'selectTab', tab: 'motion' });
    expect(s.timelineOpen).toBe(true);
  });

  it('20: × closes and marks only this effect', () => {
    let s = run(opened({ steps: ['s0', 's1'] }), { type: 'closeTimeline' });
    expect(s.timelineOpen).toBe(false);
    expect(s.manuallyClosed).toEqual({ fx: true });
    s = run(s, { type: 'openEffect', effectId: 'fx2', ids: ids({ steps: ['a', 'b'] }) });
    expect(s.timelineOpen).toBe(true);
  });

  it('21: the button opens and clears the mark; visible only with an effect and a closed timeline', () => {
    let s = run(opened({ steps: ['s0', 's1'] }), { type: 'closeTimeline' });
    expect(isTimelineButtonVisible(s)).toBe(true);
    s = run(s, { type: 'openTimeline' });
    expect(s.timelineOpen).toBe(true);
    expect(s.manuallyClosed).toEqual({});
    expect(isTimelineButtonVisible(s)).toBe(false);
    expect(isTimelineButtonVisible(createEditorState())).toBe(false);
    // After clearing the mark, auto-open works again for this effect.
    s = run(s, { type: 'closeTimeline' }, { type: 'openTimeline' }, { type: 'closeTimeline' });
    s = run(s, { type: 'openTimeline' }, { type: 'elementsChanged', ids: ids({ steps: ['s0'] }) });
    expect(s.timelineOpen).toBe(true);
  });

  it('22: never closes automatically, even when elements drop below two', () => {
    let s = opened({ steps: ['s0', 's1'] });
    s = run(
      s,
      { type: 'elementsChanged', ids: ids({ steps: ['s0'] }) },
      { type: 'selectTab', tab: 'texture' },
      { type: 'openEffect', effectId: 'fx2', ids: ids({ steps: ['a'] }) },
      { type: 'clearSelection' },
    );
    expect(s.timelineOpen).toBe(true);
  });

  it('select ignores unknown elements and works only with a shown effect', () => {
    const s = opened({ motion: ['m1'] });
    expect(run(s, { type: 'select', layer: 'motion', id: 'nope' })).toBe(s);
    const none = createEditorState();
    expect(run(none, { type: 'select', layer: 'steps', id: 'a' })).toBe(none);
  });

  it('elementsChanged without a shown effect is ignored', () => {
    const s = createEditorState();
    expect(run(s, { type: 'elementsChanged', ids: ids({ steps: ['a', 'b'] }) })).toBe(s);
  });
});

describe('openEffect across sessions (another fixture selection)', () => {
  it('carries a motion/texture selection the new selection still shows (member mode)', () => {
    const opened = run(
      createEditorState(),
      { type: 'openEffect', effectId: 'sel:a', ids: ids({ motion: ['s1', 's2'] }) },
      { type: 'select', layer: 'motion', id: 's1' },
    );
    const next = reduceEditorState(opened, { type: 'openEffect', effectId: 'sel:b', ids: ids({ motion: ['s1'] }) });
    expect(next.effectId).toBe('sel:b');
    expect(next.selection).toEqual({ layer: 'motion', id: 's1' });
    expect(next.activeTab).toBe('motion');
  });

  it('starts fresh when the selected element is gone', () => {
    const opened = run(
      createEditorState(),
      { type: 'openEffect', effectId: 'sel:a', ids: ids({ motion: ['s1'] }) },
      { type: 'select', layer: 'motion', id: 's1' },
    );
    const next = reduceEditorState(opened, { type: 'openEffect', effectId: 'sel:b', ids: ids({ motion: ['s9'] }) });
    expect(next.selection).toBeNull();
    expect(next.rememberedSelection.motion).toBeNull();
  });
});

describe('Phase 5: selected gradient stop (shared canvas ↔ panel)', () => {
  it('is set on a selected step and reset when the step changes', () => {
    let s = opened({ steps: ['0', '1'] });
    s = run(s, { type: 'select', layer: 'steps', id: '0' }, { type: 'setGradientStop', index: 1 });
    expect(s.selectedGradientStop).toBe(1);
    s = run(s, { type: 'select', layer: 'steps', id: '1' });
    expect(s.selectedGradientStop).toBeNull();
  });

  it('is reset by a tab switch, clearSelection and another effect', () => {
    const base = run(opened({ steps: ['0'], motion: ['m1'] }), { type: 'select', layer: 'steps', id: '0' }, { type: 'setGradientStop', index: 0 });
    expect(run(base, { type: 'selectTab', tab: 'motion' }).selectedGradientStop).toBeNull();
    expect(run(base, { type: 'clearSelection' }).selectedGradientStop).toBeNull();
    expect(run(base, { type: 'openEffect', effectId: 'other', ids: ids({ steps: ['0'] }) }).selectedGradientStop).toBeNull();
  });

  it('stays while the same step stays selected (element ids reported again)', () => {
    let s = run(opened({ steps: ['0'] }), { type: 'select', layer: 'steps', id: '0' }, { type: 'setGradientStop', index: 2 });
    s = run(s, { type: 'elementsChanged', ids: ids({ steps: ['0', '1'] }) });
    expect(s.selectedGradientStop).toBe(2);
  });

  it('needs a selected step', () => {
    const s = run(opened({ motion: ['m1'] }), { type: 'select', layer: 'motion', id: 'm1' });
    expect(run(s, { type: 'setGradientStop', index: 0 }).selectedGradientStop).toBeNull();
  });
});

describe('Phase 5: Reassign session (approved UX R)', () => {
  /** Motion tab with pattern segment p1 selected and a session running. */
  function session(): EditorState {
    return run(opened({ motion: ['t1', 'p1'] }), { type: 'startReassign', segmentId: 'p1' });
  }

  it('starts on a known segment and selects it', () => {
    const s = session();
    expect(s.reassign).toEqual({ segmentId: 'p1', ranks: {}, next: 0 });
    expect(s.activeTab).toBe('motion');
    expect(s.selection).toEqual({ layer: 'motion', id: 'p1' });
    expect(run(opened({ motion: ['t1'] }), { type: 'startReassign', segmentId: 'nope' }).reassign).toBeNull();
  });

  it('clicks number 1, 2, 3 …; Shift-click = the same number', () => {
    const s = run(session(),
      { type: 'assignRank', fixtureId: 'a', shift: false },
      { type: 'assignRank', fixtureId: 'b', shift: true },
      { type: 'assignRank', fixtureId: 3, shift: false },
    );
    expect(s.reassign?.ranks).toEqual({ a: 0, b: 0, 3: 1 });
    expect(s.reassign?.next).toBe(2);
    expect(reassignNumbers(s)).toEqual({ a: 1, b: 1, 3: 2 });
  });

  it('a first Shift-click gives 1', () => {
    const s = run(session(), { type: 'assignRank', fixtureId: 'a', shift: true });
    expect(s.reassign?.ranks).toEqual({ a: 0 });
    expect(s.reassign?.next).toBe(1);
  });

  it('ends with endReassign and when the selection leaves the segment', () => {
    expect(run(session(), { type: 'endReassign' }).reassign).toBeNull();
    expect(run(session(), { type: 'select', layer: 'motion', id: 't1' }).reassign).toBeNull();
    expect(run(session(), { type: 'clearSelection' }).reassign).toBeNull();
    expect(run(session(), { type: 'selectTab', tab: 'texture' }).reassign).toBeNull();
    expect(run(session(), { type: 'elementsChanged', ids: ids({ motion: ['t1'] }) }).reassign).toBeNull();
  });

  it('survives element id reports that keep the segment', () => {
    const s = run(session(), { type: 'elementsChanged', ids: ids({ motion: ['t1', 'p1', 'x'] }) });
    expect(s.reassign?.segmentId).toBe('p1');
  });

  it('assignRank without a session does nothing', () => {
    const s = opened();
    expect(run(s, { type: 'assignRank', fixtureId: 'a', shift: false })).toBe(s);
  });
});
