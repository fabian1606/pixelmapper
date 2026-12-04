/**
 * Layer entry points against a stand-in engine store with the real layer
 * modules and the real transition (preset-layers plan §11):
 * - `setActiveState`: preset + layers in one transition, broadcast and
 *   persisted as one pair, the given assignments not cleared by the preset;
 * - `toggleLayer`: a group id in the selection counts as its fixtures;
 * - lasting changes while a live layer flash is held survive its release.
 */
import { shallowReactive } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Effect } from '~/utils/effects/types';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { FixtureGroup } from '~/utils/engine/core/group';
import { fixture, layerPreset } from '~/utils/layers/test-helpers';
import { chaser } from '~/utils/layers/test-helpers';

const bus: { type: string; payload: unknown }[] = [];
const persisted: { type: string; payload: unknown }[] = [];

/** Rig: group g1 with f0, f1; loose f2, f3 (RGB + dimmer). */
const fixtures: Fixture[] = [0, 1, 2, 3].map(i => fixture(`f${i}`, i, 0, ['DIMMER', 'RED', 'GREEN', 'BLUE']));
const group = new FixtureGroup('g1', 'Front');
for (const f of fixtures.slice(0, 2)) group.addChild(f);

/** Color values layer with one RED value. */
function redLayer(id: string, red: number): Preset {
  const { stepValues: _s, ...timing } = chaser([0]);
  return layerPreset(id, { layer: 'steps', category: 'color', values: { steps: [{ RED: red }], chaser: timing } });
}

/** Ordinary preset with RED on every fixture. */
const colorPreset: Preset = {
  id: 'P', name: 'P', createdAt: '',
  categories: [{ type: 'color', label: '', fixtureIds: fixtures.map(f => f.id), channels: [{ channelIndex: 1, channelType: 'RED', stepValues: [9], chaserConfig: chaser([9]) }] }],
};

const store = shallowReactive({
  savedPresets: [colorPreset, redLayer('L', 100), redLayer('M', 200)] as Preset[],
  selectedPresetId: null as string | null,
  activeLayers: [] as LayerAssignment[],
  selectedIds: new Set<string | number>(),
  sceneNodes: [group, fixtures[2]!, fixtures[3]!] as unknown[],
  flatFixtures: fixtures,
  effects: [] as Effect[],
  writes: 0,
  syncs: 0,
  setEffects(next: Effect[]) { store.effects = next; store.writes++; },
  triggerCanvasSync() { store.syncs++; },
});

vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => store }));
vi.mock('~/stores/live-bus-store', () => ({
  useLiveBusStore: () => ({ dispatch: (type: string, payload: unknown) => bus.push({ type, payload }), isApplyingRemote: () => false }),
}));
vi.mock('./use-history', () => ({ persistChange: (type: string, payload: unknown) => persisted.push({ type, payload }) }));
vi.mock('~/composables/live-ops/color-override-ops', () => ({ forgetColorOverride: () => {} }));

const { setActiveState, setLayerAssignment, toggleLayer } = await import('./layer-activation');
const { setActivePreset } = await import('./preset-activation');
const { pressLayerFlash, releaseLayerFlash, resetLayerFlashes } = await import('~/composables/live-ops/layer-buttons');

/** RED value of each fixture. */
const reds = () => fixtures.map(f => f.channels[1]!.chaserConfig.stepValues[0]);
/** Assignments as `id[fixtures]` strings. */
const show = (list: readonly LayerAssignment[]) => list.map(a => `${a.presetId}[${a.fixtureIds.join(',')}]`);

beforeEach(async () => {
  resetLayerFlashes();
  store.selectedPresetId = null;
  store.activeLayers = [];
  store.selectedIds = new Set();
  await Promise.resolve();
  bus.length = 0;
  persisted.length = 0;
  store.writes = 0;
  store.syncs = 0;
});

describe('setActiveState', () => {
  it('switches preset and layers in one transition and keeps the given assignments', async () => {
    setActiveState('P', [{ presetId: 'L', fixtureIds: ['f0'] }]);
    expect(store.selectedPresetId).toBe('P');
    // The preset fills color on f0, but the given assignment is not cleared.
    expect(show(store.activeLayers)).toEqual(['L[f0]']);
    expect(reds()).toEqual([100, 9, 9, 9]);
    expect(store.syncs).toBe(1);
    await Promise.resolve();
    expect(bus.map(b => b.type)).toEqual(['preset.set', 'layers.set']);
    expect(bus[0]!.payload).toEqual({ presetId: 'P', assignments: [{ presetId: 'L', fixtureIds: ['f0'] }] });
    expect(persisted.map(p => p.type)).toEqual(['SetActivePreset', 'SetActiveLayers']);
  });

  it('does nothing when preset and layers are already active', async () => {
    setActiveState('P', [{ presetId: 'L', fixtureIds: ['f0'] }]);
    await Promise.resolve();
    bus.length = 0;
    store.syncs = 0;
    setActiveState('P', [{ presetId: 'L', fixtureIds: ['f0'] }]);
    await Promise.resolve();
    expect(store.syncs).toBe(0);
    expect(bus).toEqual([]);
  });
});

describe('toggleLayer target', () => {
  it('a selected group counts as its fixtures', () => {
    store.selectedIds = new Set(['g1']);
    toggleLayer('L');
    expect(show(store.activeLayers)).toEqual(['L[f0,f1]']);
  });
});

describe('lasting changes while a layer flash is held', () => {
  it('a layer assigned during the hold stays after release', async () => {
    store.selectedIds = new Set(['f0']);
    pressLayerFlash('k', 'M');
    expect(show(store.activeLayers)).toEqual(['M[f0]']);
    setLayerAssignment('L', ['f2']);
    expect(show(store.activeLayers)).toEqual(['L[f2]', 'M[f0]']);
    await Promise.resolve();
    // The lasting list is persisted, not the held look.
    expect(persisted.at(-1)).toEqual({ type: 'SetActiveLayers', payload: { assignments: [{ presetId: 'L', fixtureIds: ['f2'] }] } });
    releaseLayerFlash('k');
    expect(show(store.activeLayers)).toEqual(['L[f2]']);
  });

  it('a held layer stays on top of a slot the lasting change also fills', () => {
    store.activeLayers = [{ presetId: 'L', fixtureIds: ['f0', 'f1'] }];
    store.selectedIds = new Set(['f0']);
    pressLayerFlash('k', 'M');
    expect(show(store.activeLayers)).toEqual(['L[f1]', 'M[f0]']);
    setLayerAssignment('L', null);
    expect(show(store.activeLayers)).toEqual(['M[f0]']);
    releaseLayerFlash('k');
    expect(show(store.activeLayers)).toEqual([]);
  });

  it('a preset switch during the hold clears the filled slots of the lasting list', () => {
    store.activeLayers = [{ presetId: 'L', fixtureIds: ['f2'] }];
    store.selectedIds = new Set(['f0']);
    pressLayerFlash('k', 'M');
    setActivePreset('P');
    expect(store.selectedPresetId).toBe('P');
    expect(show(store.activeLayers)).toEqual(['M[f0]']);
    releaseLayerFlash('k');
    expect(show(store.activeLayers)).toEqual([]);
    expect(reds()).toEqual([9, 9, 9, 9]);
  });
});
