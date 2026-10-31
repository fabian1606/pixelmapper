/**
 * Phase 5 additions of the effect-editor store (plan §4.6): the shared
 * gradient stop selection and the Reassign session API the panel and the
 * canvas code against. The transitions themselves are tested on the reducer
 * (`app/utils/effects/editor-state.test.ts`).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useEffectEditorStore } from './effect-editor-store';
import type { Fixture } from '~/utils/engine/core/fixture';

/** Minimal fixture stand-ins (the store only reads the ids). */
const fx = (...ids: string[]) => ids.map(id => ({ id }) as unknown as Fixture);

describe('effect-editor store: Phase 5', () => {
  beforeEach(() => setActivePinia(createPinia()));

  /** Store with effect `fx` open: steps 0/1, motion segment p1. */
  function opened() {
    const store = useEffectEditorStore();
    store.setPanelContext('color', fx('a', 'b'));
    store.openEffect('fx', { steps: ['0', '1'], motion: ['p1'], texture: [] });
    return store;
  }

  it('setGradientStop is shared and reset by a step change', () => {
    const store = opened();
    store.select('steps', '0');
    store.setGradientStop(1);
    expect(store.selectedGradientStop).toBe(1);
    store.select('steps', '1');
    expect(store.selectedGradientStop).toBeNull();
  });

  it('a different fixture selection resets the stop; the same one keeps it', () => {
    const store = opened();
    store.select('steps', '0');
    store.setGradientStop(0);
    store.setPanelContext('color', fx('a', 'b'));
    expect(store.selectedGradientStop).toBe(0);
    store.setPanelContext('color', fx('a'));
    expect(store.selectedGradientStop).toBeNull();
  });

  it('finishReassign returns the session ranks and ends it', () => {
    const store = opened();
    store.startReassign('p1');
    expect(store.activeTab).toBe('motion');
    store.assignRank('a', false);
    store.assignRank('b', true);
    store.assignRank('c', false);
    expect(store.reassign?.ranks).toEqual({ a: 0, b: 0, c: 1 });
    expect(store.finishReassign()).toEqual({ a: 0, b: 0, c: 1 });
    expect(store.reassign).toBeNull();
    expect(store.finishReassign()).toBeNull();
  });

  it('cancelReassign ends without ranks', () => {
    const store = opened();
    store.startReassign('p1');
    store.assignRank('a', false);
    store.cancelReassign();
    expect(store.reassign).toBeNull();
  });
});
