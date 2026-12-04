/**
 * Saving with links (`linkUnchangedLayerSlots`, plan §4.1) and deleting a
 * layer preset (`DeletePresetCommand`, plan §7). `~/utils/layers/*` is mocked.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { linkUnchangedLayerSlots } from './preset-layer-links';
import { DeletePresetCommand } from '../commands/preset-commands';
import type { LayerDeleteHost } from '../commands/layer-delete';
import { channelRow, fakeLayerSlotsOf, fakeMaterialize, fixture, preset, valuesLayer, effectLayer } from './preset-stack.fixture';

vi.mock('~/utils/layers/materialize', () => ({
  materializeLayer: (...a: Parameters<typeof fakeMaterialize>) => fakeMaterialize(...a),
}));
vi.mock('~/utils/layers/slots', () => ({
  layerSlotsOf: (p: Parameters<typeof fakeLayerSlotsOf>[0]) => fakeLayerSlotsOf(p),
  fillsSlot: (p: Parameters<typeof fakeLayerSlotsOf>[0], s: { layer: string; category: string }) => fakeLayerSlotsOf(p).some(x => x.layer === s.layer && x.category === s.category),
  unassignLayer: (list: LayerAssignment[], id: string) => list.filter(a => a.presetId !== id),
}));
// Command modules pull in the stores (import cycle outside a Nuxt app).
vi.mock('../composables/preset-activation', () => ({ applyActivePreset: () => {} }));
vi.mock('../composables/preset-transition', () => ({ applyActiveState: () => {}, settlePresetSelection: () => {} }));
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => { throw new Error('no store in tests'); } }));

describe('linkUnchangedLayerSlots', () => {
  const fixtures = [fixture('a'), fixture('b', 1)];
  const presets = [valuesLayer('L', 10)];
  const assignments: LayerAssignment[] = [{ presetId: 'L', fixtureIds: ['a', 'b'] }];

  it('replaces an unchanged slot by one source row', () => {
    const rows = [channelRow('color', ['a', 'b'], 10), channelRow('dimmer', ['a', 'b'], 200)];
    const out = linkUnchangedLayerSlots(rows, assignments, presets, fixtures);
    expect(out).toEqual([
      rows[1],
      { type: 'color', label: 'L', fixtureIds: ['a', 'b'], channels: [], source: 'L', layer: 'steps' },
    ]);
  });

  it('keeps the slot inline when it was edited on any fixture', () => {
    const rows = [channelRow('color', ['a'], 10), channelRow('color', ['b'], 99)];
    expect(linkUnchangedLayerSlots(rows, assignments, presets, fixtures)).toEqual(rows);
  });
});

describe('DeletePresetCommand with layers', () => {
  /** Host with plain state. */
  function host(layers: LayerAssignment[]) {
    const state = { layers };
    const h: LayerDeleteHost = {
      getFixtures: () => [fixture('a')],
      getActiveLayers: () => state.layers,
      setActiveLayers: (next) => { state.layers = next; },
    };
    return { h, state };
  }

  it('inlines source rows, drops the assignments and undoes both', () => {
    const layer = valuesLayer('L', 10);
    const user = preset('p', [{ type: 'color', label: 'L', fixtureIds: ['a'], channels: [], source: 'L', layer: 'steps' }]);
    let presets: Preset[] = [user, layer, effectLayer('M', 'motion')];
    let selected: string | null = 'p';
    const { h, state } = host([{ presetId: 'L', fixtureIds: ['a'] }, { presetId: 'M', fixtureIds: ['a'] }]);
    const cmd = new DeletePresetCommand(layer, () => presets, (p) => { presets = p; }, () => selected, (id) => { selected = id; }, h);

    cmd.execute();
    expect(presets.map(p => p.id)).toEqual(['p', 'M']);
    expect(presets[0]!.categories).toMatchObject([{ type: 'color', fixtureIds: ['a'], layer: 'steps', channels: [{ stepValues: [10] }] }]);
    expect(state.layers).toEqual([{ presetId: 'M', fixtureIds: ['a'] }]);
    expect(selected).toBe('p');

    cmd.undo();
    expect(presets.map(p => p.id)).toEqual(['p', 'L', 'M']);
    expect(presets[0]).toBe(user);
    expect(state.layers).toEqual([{ presetId: 'L', fixtureIds: ['a'] }, { presetId: 'M', fixtureIds: ['a'] }]);
    expect(selected).toBe('p');
  });

  it('an ordinary preset never reads the layer host', () => {
    let presets: Preset[] = [preset('p', [channelRow('color', ['a'], 1)])];
    let selected: string | null = 'p';
    const cmd = new DeletePresetCommand(presets[0]!, () => presets, (p) => { presets = p; }, () => selected, (id) => { selected = id; });
    cmd.execute();
    expect(presets).toEqual([]);
    expect(selected).toBeNull();
    cmd.undo();
    expect(presets.map(p => p.id)).toEqual(['p']);
    expect(selected).toBe('p');
  });
});
