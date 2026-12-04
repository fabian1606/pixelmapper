/**
 * Slot menu of an expanded preset: each entry produces one
 * `OverwritePresetCommand` from E's slot functions (old categories → new
 * categories), "Save as layer" saves the layer and links it in one step, and
 * the command refreshes the active state only when the preset is active.
 * E's functions, `abstractLayer` and the refresh wrapper are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerContent } from '~/utils/layers/types';

// ── Mocks ────────────────────────────────────────────────────────────────────

// The preset commands reach the store only through the layer-delete host.
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => { throw new Error('no store in tests'); } }));

const setSlotSource = vi.fn();
const detachSlot = vi.fn();
const clearSlot = vi.fn();
const slotRows = vi.fn();
vi.mock('~/components/engine/composables/preset-layer-links', () => ({
  setSlotSource: (...a: unknown[]) => setSlotSource(...a),
  detachSlot: (...a: unknown[]) => detachSlot(...a),
  clearSlot: (...a: unknown[]) => clearSlot(...a),
  slotRows: (...a: unknown[]) => slotRows(...a),
}));
vi.mock('~/components/engine/composables/preset-stack', () => ({
  NO_LAYERS: [],
  resolveActive: (p: Preset) => p,
}));
const abstractLayer = vi.fn();
vi.mock('~/utils/layers/abstract', () => ({ abstractLayer: (a: unknown) => abstractLayer(a) }));
vi.mock('~/utils/layers/naming', () => ({ suggestLayerName: () => 'New Layer' }));
vi.mock('~/components/engine/composables/layer-activation', () => ({ setLayerAssignment: vi.fn() }));
/** Recorded refresh wraps: the inner command and the "affects active" predicate. */
const wraps: { inner: Command; scope: unknown; affects: () => boolean }[] = [];
vi.mock('./active-slot-refresh', () => ({
  withActiveSlotRefresh: (inner: Command, scope: unknown, affects: () => boolean) => {
    wraps.push({ inner, scope, affects });
    return inner;
  },
}));

const { useSlotMenu } = await import('./use-slot-menu');
const { OverwritePresetCommand } = await import('~/components/engine/commands/preset-commands');
const { CompositeCommand } = await import('~/components/engine/commands/composite-command');

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** Linked motion row on fixtures 1, 2. */
const linkedRow: PresetCategory = { type: 'dimmer', label: 'Sweep', fixtureIds: [1, 2], channels: [], source: 'sweep', layer: 'motion' };
/** Inline colour row on fixtures 1, 2. */
const inlineRow: PresetCategory = { type: 'color', label: 'Front', fixtureIds: [1, 2], channels: [{ channelIndex: 0, channelType: 'RED', stepValues: [255] }] };

/** Values content returned by the mocked `abstractLayer`. */
const content: LayerContent = { layer: 'steps', parts: [{ category: 'color', values: { steps: [{ RED: 255 }], chaser: {} as never } }] };

/** Panel state with a look and a variant of it. */
function setup(selected: string | null = null) {
  const look: Preset = { id: 'look', name: 'Opener', createdAt: '', categories: [linkedRow, inlineRow] };
  const variant: Preset = { id: 'var', name: 'V', createdAt: '', categories: [], basePresetId: 'look' };
  const savedPresets = ref<Preset[]>([look, variant]);
  const selectedPresetId = ref<string | null>(selected);
  const executed: Command[] = [];
  const history = { execute: (c: Command) => { c.execute(); executed.push(c); } };
  const menu = useSlotMenu({ savedPresets, fixtures: () => [], selectedPresetId, history });
  return { menu, look, savedPresets, selectedPresetId, executed };
}

/** Next categories the mocked slot functions return. */
const NEXT: PresetCategory[] = [{ type: 'dimmer', label: 'Circle', fixtureIds: [1, 2], channels: [], source: 'circle', layer: 'motion' }];

beforeEach(() => {
  wraps.length = 0;
  for (const fn of [setSlotSource, detachSlot, clearSlot]) {
    fn.mockReset();
    fn.mockReturnValue(NEXT);
  }
  slotRows.mockReset().mockReturnValue([inlineRow]);
  abstractLayer.mockReset().mockReturnValue({ ok: true, content, fixtureIds: [1, 2], suggestedName: 'Red' });
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe('slot menu → OverwritePresetCommand', () => {
  it('choosing a layer overwrites with setSlotSource for the row slot and fixtures', () => {
    const { menu, look, savedPresets, executed } = setup();
    const before = look.categories;
    menu.chooseLayer(look, linkedRow, 'circle');
    expect(setSlotSource).toHaveBeenCalledWith(look, { layer: 'motion', category: 'dimmer' }, [1, 2], 'circle', savedPresets.value, []);
    const cmd = executed[0] as InstanceType<typeof OverwritePresetCommand>;
    expect(cmd).toBeInstanceOf(OverwritePresetCommand);
    expect(cmd.toPayload()).toMatchObject({ presetId: 'look', oldCats: before, newCats: NEXT });
    expect(savedPresets.value.find(p => p.id === 'look')!.categories).toEqual(NEXT);
  });

  it('choosing the current layer does nothing', () => {
    const { menu, look, executed } = setup();
    menu.chooseLayer(look, linkedRow, 'sweep');
    expect(executed).toHaveLength(0);
  });

  it('detach uses detachSlot; inline rows cannot be detached', () => {
    const { menu, look, executed } = setup();
    menu.detach(look, inlineRow);
    expect(executed).toHaveLength(0);
    menu.detach(look, linkedRow);
    expect(detachSlot).toHaveBeenCalledWith(look, { layer: 'motion', category: 'dimmer' }, [1, 2], expect.any(Array), []);
    expect((executed[0] as InstanceType<typeof OverwritePresetCommand>).toPayload().newCats).toEqual(NEXT);
  });

  it('remove uses clearSlot', () => {
    const { menu, look, executed } = setup();
    menu.remove(look, inlineRow);
    expect(clearSlot).toHaveBeenCalledWith(look, { layer: 'steps', category: 'color' }, [1, 2], expect.any(Array), []);
    expect(executed[0]).toBeInstanceOf(OverwritePresetCommand);
  });
});

describe('save as layer', () => {
  it('saves the layer and links it in one undo step', () => {
    const { menu, look, savedPresets, executed } = setup();
    const layer = menu.saveAsLayer(look, inlineRow)!;
    expect(layer).toMatchObject({ name: 'New Layer', layer: 'steps', content });
    expect(abstractLayer).toHaveBeenCalledWith({ layer: 'steps', category: 'color', rows: [inlineRow], fixtures: [] });
    // setSlotSource already sees the new layer.
    const all = setSlotSource.mock.calls[0]![4] as Preset[];
    expect(all.map(p => p.id)).toContain(layer.id);
    expect(setSlotSource.mock.calls[0]![3]).toBe(layer.id);
    expect(executed).toHaveLength(1);
    expect(executed[0]).toBeInstanceOf(CompositeCommand);
    expect(savedPresets.value.map(p => p.id)).toContain(layer.id);
    executed[0]!.undo();
    expect(savedPresets.value.map(p => p.id)).not.toContain(layer.id);
  });

  it('is refused with the values-differ reason', () => {
    abstractLayer.mockReturnValue({ ok: false, reason: 'values-differ' });
    const { menu, look, executed } = setup();
    expect(menu.abstractSlot(look, inlineRow)).toEqual({ ok: false, reason: 'values-differ' });
    expect(menu.saveAsLayer(look, inlineRow)).toBeNull();
    expect(executed).toHaveLength(0);
  });

  it('is not offered for linked rows', () => {
    const { menu, look } = setup();
    expect(menu.saveAsLayer(look, linkedRow)).toBeNull();
  });
});

describe('active refresh', () => {
  it('refreshes the row slot only while the preset (or its variant) is active', () => {
    const { menu, look, selectedPresetId } = setup();
    menu.remove(look, linkedRow);
    const { scope, affects } = wraps[0]!;
    expect(scope).toEqual({ slot: { layer: 'motion', category: 'dimmer' }, fixtureIds: [1, 2] });
    expect(affects()).toBe(false);
    selectedPresetId.value = 'look';
    expect(affects()).toBe(true);
    selectedPresetId.value = 'var';
    expect(affects()).toBe(true);
    selectedPresetId.value = 'other';
    expect(affects()).toBe(false);
  });
});
