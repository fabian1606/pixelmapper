/**
 * Overwriting a layer with the current state (`layer-overwrite.ts`): the
 * snapshot over some or all categories, the per-slot unsaved index, and the
 * overwrite of an active (multi-category) layer including the refusal.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Command } from './use-history';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { fixture } from '~/utils/layers/test-helpers';

const store = { savedPresets: [] as Preset[], activeLayers: [] as LayerAssignment[], flatFixtures: [] as ReturnType<typeof fixture>[], effects: [] as never[] };
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => store }));
// The refresh re-applies through the store's activation context; here it only runs the command.
const scopes: unknown[] = [];
vi.mock('~/components/engine/presets/active-slot-refresh', () => ({
  withActiveSlotRefresh: (inner: Command, scope: unknown) => { scopes.push(scope); return inner; },
}));
const { abstractSlotState, overwriteActiveLayer, slotHasUnsaved, slotUnsavedIndex } = await import('./layer-overwrite');
const { layerContentOf } = await import('~/utils/layers/resolve');

/** Two fixtures with color + dimmer, live values RED / DIMMER. */
function rig(red: number, dim: [number, number]) {
  return [
    fixture(1, 0, 0, [{ type: 'RED', values: [red] }, { type: 'DIMMER', values: [dim[0]] }]),
    fixture(2, 1, 0, [{ type: 'RED', values: [red] }, { type: 'DIMMER', values: [dim[1]] }]),
  ];
}

describe('abstractSlotState', () => {
  it('captures every category of the kind, or only the given ones', () => {
    const fixtures = rig(255, [80, 80]);
    const all = abstractSlotState('steps', null, [1, 2], fixtures, []);
    expect(all.ok && all.content.parts.map(p => p.category)).toEqual(['color', 'dimmer']);
    const color = abstractSlotState('steps', ['color'], [1, 2], fixtures, []);
    expect(color.ok && color.content.parts.map(p => p.category)).toEqual(['color']);
  });
});

describe('slotUnsavedIndex', () => {
  it('answers per slot and fixture', () => {
    const index = slotUnsavedIndex([{ type: 'color', label: '', fixtureIds: [2], channels: [] }]);
    expect(slotHasUnsaved(index, { layer: 'steps', category: 'color' }, [1, 2])).toBe(true);
    expect(slotHasUnsaved(index, { layer: 'steps', category: 'color' }, [1])).toBe(false);
    expect(slotHasUnsaved(index, { layer: 'motion', category: 'color' }, [2])).toBe(false);
  });
});

describe('overwriteActiveLayer', () => {
  /** Stored layer with the content captured from `fixtures`. */
  function storedLayer(fixtures: ReturnType<typeof rig>): Preset {
    const res = abstractSlotState('steps', null, [1, 2], fixtures, []);
    if (!res.ok) throw new Error('abstract failed');
    return { id: 'S', name: 'Scene', createdAt: '', categories: [], layer: 'steps', content: res.content };
  }

  it('updates all parts from the current state as one command', () => {
    store.savedPresets = [storedLayer(rig(255, [80, 80]))];
    store.activeLayers = [{ presetId: 'S', fixtureIds: [1, 2] }];
    store.flatFixtures = rig(10, [30, 30]);
    const executed: Command[] = [];
    expect(overwriteActiveLayer('S', { execute: (c) => { executed.push(c); c.execute(); } })).toEqual({ ok: true });
    expect(executed).toHaveLength(1);
    const content = layerContentOf(store.savedPresets[0]!, store.savedPresets)!;
    if (content.layer !== 'steps') throw new Error('unreachable');
    expect(content.parts.map(p => [p.category, p.values.steps[0]])).toEqual([['color', { RED: 10 }], ['dimmer', { DIMMER: 30 }]]);
    expect(scopes.at(-1)).toEqual({ slot: [{ layer: 'steps', category: 'color' }, { layer: 'steps', category: 'dimmer' }] });
  });

  it('refuses differing values with the category, and an inactive layer', () => {
    store.savedPresets = [storedLayer(rig(255, [80, 80]))];
    store.activeLayers = [{ presetId: 'S', fixtureIds: [1, 2] }];
    store.flatFixtures = rig(10, [30, 90]);
    const execute = vi.fn();
    expect(overwriteActiveLayer('S', { execute })).toEqual({ ok: false, reason: 'values-differ', category: 'dimmer' });
    store.activeLayers = [];
    expect(overwriteActiveLayer('S', { execute })).toEqual({ ok: false, reason: 'inactive' });
    expect(execute).not.toHaveBeenCalled();
  });
});
