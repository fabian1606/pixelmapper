/**
 * Button runtime with select actions and layer presets (preset-layers plan
 * L11, §6): select writes the per-client selection, layer presets route to
 * the layer entry points instead of the active preset, held layers restore
 * the assignments from before, and Step back restores the assignments.
 * The engine store is a reactive stand-in; layer entry points are mocked.
 */
import { reactive } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FixtureGroup } from '~/utils/engine/core/group';
import type { SceneNode } from '~/utils/engine/core/group';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import type { ButtonAction, LiveMapping } from '~/utils/live/types';

const calls: string[] = [];

/** Layer preset of a slot (content only read for its part's category). */
function layer(id: string, category: 'color' | 'dimmer', type?: 'flash'): Preset {
  return {
    id, name: id, createdAt: '', categories: [], layer: 'steps', ...(type ? { type } : {}),
    content: { layer: 'steps', parts: [{ category }] } as unknown as Preset['content'],
  };
}

/** Scene: group g1 (fixtures 1, 2), fixture 3. */
const group = new FixtureGroup('g1', 'Front');
const f1 = { id: 1, parent: group } as unknown as SceneNode;
const f2 = { id: 2, parent: group } as unknown as SceneNode;
const f3 = { id: 3, parent: null } as unknown as SceneNode;
group.children.push(f1, f2);

const engineStore = reactive({
  savedPresets: [
    { id: 'warm', name: 'Warm', createdAt: '', categories: [] },
    layer('red', 'color'),
    layer('blue', 'color'),
    layer('pulse', 'dimmer', 'flash'),
  ] as Preset[],
  selectedPresetId: null as string | null,
  activeLayers: [] as LayerAssignment[],
  selectedIds: new Set<string | number>(),
  sceneNodes: [group, f3] as SceneNode[],
  flatFixtures: [f1, f2, f3] as unknown[],
  engine: { globalBpm: { value: 120 } },
  speedMultiplier: 1,
  baseBpm: 120,
  setSpeedMultiplier: (m: number) => { engineStore.speedMultiplier = m; },
});

vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => engineStore }));
vi.mock('~/stores/live-bus-store', () => ({ useLiveBusStore: () => ({ dispatch: (t: string) => calls.push(`bus:${t}`) }) }));
vi.mock('~/stores/live-mode-store', () => ({ useLiveModeStore: () => ({ activeSectionMembers: new Map() }) }));
vi.mock('~/components/engine/composables/preset-activation', () => ({
  setActivePreset: (id: string | null) => { calls.push(`preset:${id}`); engineStore.selectedPresetId = id; },
  pressFlashPreset: (_k: string, id: string) => calls.push(`flash+:${id}`),
  releaseFlashPreset: () => calls.push('flash-'),
  stopEverything: () => { calls.push('stopEverything'); engineStore.selectedPresetId = null; },
}));
vi.mock('~/components/engine/composables/preset-resolve', () => ({ resolvePreset: (p: unknown) => p }));
vi.mock('~/components/engine/composables/preset-stack', () => ({ NO_LAYERS: [], resolveActive: (p: unknown) => p }));
vi.mock('./color-override-ops', () => ({ getColorOverride: () => null, setColorOverride: () => {} }));
vi.mock('./apply-mapping', () => ({ applyMapping: (m: LiveMapping) => calls.push(`apply:${m.type}`) }));
// Target rule stand-in: the selection, else every fixture (category checks need real channels).
vi.mock('~/utils/layers/slots', async (orig) => ({
  ...(await orig<typeof import('~/utils/layers/slots')>()),
  resolveLayerTarget: ({ selectedIds }: { selectedIds: ReadonlySet<string | number> }) =>
    selectedIds.size > 0 ? [...selectedIds].map(Number) : [1, 2, 3],
}));
vi.mock('~/components/engine/composables/layer-activation', () => ({
  setActiveLayers: (a: LayerAssignment[], opts?: { persist?: boolean }) => {
    calls.push(`layers:${a.map(x => `${x.presetId}[${x.fixtureIds.join(',')}]`).join(' ')}${opts?.persist === false ? ' (temp)' : ''}`);
    engineStore.activeLayers = a.map(x => ({ ...x, fixtureIds: [...x.fixtureIds] }));
  },
  toggleLayer: (id: string) => {
    calls.push(`toggleLayer:${id}`);
    const on = engineStore.activeLayers.some(a => a.presetId === id);
    engineStore.activeLayers = on
      ? engineStore.activeLayers.filter(a => a.presetId !== id)
      : [...engineStore.activeLayers, { presetId: id, fixtureIds: [1, 2, 3] }];
  },
  setActiveState: (id: string | null, a: LayerAssignment[]) => {
    calls.push(`state:${id}|${a.map(x => `${x.presetId}[${x.fixtureIds.join(',')}]`).join(' ')}`);
    engineStore.selectedPresetId = id;
    engineStore.activeLayers = a.map(x => ({ ...x, fixtureIds: [...x.fixtureIds] }));
  },
  setLayerAssignment: (id: string) => calls.push(`assign:${id}`),
  clearLayerSlot: () => calls.push('clearSlot'),
}));

const { pressButton, releaseButton, isButtonActive, stopAll } = await import('./button-runtime');
const { stepBack, clearLiveHistory } = await import('./live-history');

/** Button with one action. */
const btn = (trigger: ButtonAction['trigger'], action: LiveMapping, extra: Partial<ButtonAction> = {}): ButtonAction[] =>
  [{ id: 'a', trigger, action, ...extra }];
const ctx = { key: 'b1' };

beforeEach(() => {
  calls.length = 0;
  engineStore.selectedPresetId = null;
  engineStore.activeLayers = [];
  engineStore.selectedIds = new Set();
});
afterEach(() => {
  stopAll();
  clearLiveHistory();
});

describe('select action', () => {
  it('toggle adds the group, lights up, and removes it on the next press', () => {
    const actions = btn('toggle', { type: 'select', groupId: 'g1' });
    const before = engineStore.selectedIds;
    pressButton(actions, ctx);
    releaseButton(actions, ctx);
    expect(engineStore.selectedIds).not.toBe(before);
    expect([...engineStore.selectedIds]).toEqual([1, 2]);
    expect(isButtonActive('b1', actions)).toBe(true);
    pressButton(actions, ctx);
    releaseButton(actions, ctx);
    expect([...engineStore.selectedIds]).toEqual([]);
    expect(isButtonActive('b1', actions)).toBe(false);
  });

  it('is lit when the target is covered by a selected group, and splits it on removal', () => {
    engineStore.selectedIds = new Set(['g1']);
    const actions = btn('toggle', { type: 'select', fixtureId: '1' });
    expect(isButtonActive('b1', actions)).toBe(true);
    pressButton(actions, ctx);
    expect([...engineStore.selectedIds]).toEqual([2]);
  });

  it('while pressed adds on press and removes on release', () => {
    engineStore.selectedIds = new Set([3]);
    const actions = btn('hold', { type: 'select', fixtureId: 1 });
    pressButton(actions, ctx);
    expect([...engineStore.selectedIds]).toEqual([3, 1]);
    releaseButton(actions, ctx);
    expect([...engineStore.selectedIds]).toEqual([3]);
  });

  it('clear selection empties it and records no Step back', () => {
    engineStore.selectedIds = new Set([1, 3]);
    pressButton(btn('press', { type: 'clear-selection' }), ctx);
    expect(engineStore.selectedIds.size).toBe(0);
    expect(stepBack()).toBe(false);
  });
});

describe('layer buttons', () => {
  it('a layer preset toggles the layer instead of switching the preset', () => {
    const actions = btn('press', { type: 'preset', presetId: 'red' });
    pressButton(actions, ctx);
    expect(calls).toEqual(['toggleLayer:red']);
    expect(isButtonActive('b1', actions)).toBe(true);
    // Ordinary presets are unchanged.
    pressButton(btn('press', { type: 'preset', presetId: 'warm' }), { key: 'b2' });
    expect(calls).toContain('preset:warm');
  });

  it('while pressed assigns temporarily and restores the assignments from before', () => {
    engineStore.activeLayers = [{ presetId: 'blue', fixtureIds: [1, 2, 3] }];
    engineStore.selectedIds = new Set([1]);
    const actions = btn('hold', { type: 'preset', presetId: 'red' });
    pressButton(actions, ctx);
    expect(calls.at(-1)).toBe('layers:blue[2,3] red[1] (temp)');
    expect(isButtonActive('b1', actions)).toBe(true);
    releaseButton(actions, ctx);
    expect(calls.at(-1)).toBe('layers:blue[1,2,3] (temp)');
  });

  it('a flash layer is temporary even on press, and several held ones release in any order', () => {
    const flash = btn('press', { type: 'preset', presetId: 'pulse' });
    const held = btn('hold', { type: 'preset', presetId: 'red' });
    pressButton(flash, { key: 'f' });
    engineStore.selectedIds = new Set([2]);
    pressButton(held, { key: 'h' });
    expect(calls.at(-1)).toBe('layers:pulse[1,2,3] red[2] (temp)');
    // Releasing the flash does not end it (forever press); releasing the held one keeps the flash.
    releaseButton(held, { key: 'h' });
    expect(calls.at(-1)).toBe('layers:pulse[1,2,3] (temp)');
  });

  it('Step back restores the assignments together with the preset', () => {
    engineStore.activeLayers = [{ presetId: 'blue', fixtureIds: [1] }];
    pressButton(btn('press', { type: 'preset', presetId: 'red' }), ctx);
    expect(engineStore.activeLayers.map(a => a.presetId)).toEqual(['blue', 'red']);
    expect(stepBack()).toBe(true);
    expect(calls.at(-1)).toBe('state:null|blue[1]');
    expect(engineStore.activeLayers.map(a => a.presetId)).toEqual(['blue']);
  });

  it('a step recorded while a layer is held stores the lasting layers, not the held look', () => {
    engineStore.activeLayers = [{ presetId: 'blue', fixtureIds: [1, 2, 3] }];
    const held = btn('hold', { type: 'preset', presetId: 'pulse' });
    pressButton(held, { key: 'h' });
    // A lasting change while held (records the look before it).
    pressButton(btn('press', { type: 'preset', presetId: 'warm' }), ctx);
    releaseButton(held, { key: 'h' });
    calls.length = 0;
    expect(stepBack()).toBe(true);
    expect(calls[0]).toBe('state:null|blue[1,2,3]');
  });

  it('Step back over a preset switch restores preset and layers in one call', () => {
    engineStore.activeLayers = [{ presetId: 'red', fixtureIds: [1, 2] }];
    pressButton(btn('press', { type: 'preset', presetId: 'warm' }), ctx);
    // The preset switch cleared the layer (as a filled slot would).
    engineStore.activeLayers = [];
    calls.length = 0;
    expect(stepBack()).toBe(true);
    expect(calls).toEqual(['state:null|red[1,2]']);
    expect(engineStore.selectedPresetId).toBeNull();
  });
});
