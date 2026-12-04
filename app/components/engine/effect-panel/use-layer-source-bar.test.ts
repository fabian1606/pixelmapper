/**
 * Change bar of the effect panel: the state machine (none / linked /
 * changed), that nothing is computed without a supplying layer, and what
 * Update / Save as variant / Save as new layer / Discard do. E's functions,
 * `extractCategories`, `abstractLayer` and the refresh helpers are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerContent } from '~/utils/layers/types';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';

// ── Mocks ────────────────────────────────────────────────────────────────────

vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => { throw new Error('no store in tests'); } }));
const activeSlotSource = vi.fn();
vi.mock('~/components/engine/composables/layer-slot-state', () => ({
  activeSlotSource: (...a: unknown[]) => activeSlotSource(...a),
}));
vi.mock('~/components/engine/composables/preset-layer-links', () => ({
  layerUsageCounts: () => new Map([['sweep', 3]]),
}));
const extractCategories = vi.fn();
vi.mock('~/components/engine/composables/preset-diff', () => ({
  extractCategories: (...a: unknown[]) => extractCategories(...a),
}));
vi.mock('~/utils/layers/naming', () => ({ suggestLayerName: () => 'Sweep 2' }));
const setLayerAssignment = vi.fn();
vi.mock('~/components/engine/composables/layer-activation', () => ({
  setLayerAssignment: (...a: unknown[]) => setLayerAssignment(...a),
}));
/** The shared overwrite code (E): the slot abstraction and the update command are recorded. */
const abstractSlotState = vi.fn();
const updates: { layerId: string; content: LayerContent; slots: unknown }[] = [];
vi.mock('~/components/engine/composables/layer-overwrite', () => ({
  abstractSlotState: (...a: unknown[]) => abstractSlotState(...a),
  layerUpdateCommand: (args: { layerId: string; content: LayerContent; slots: unknown; getSavedPresets: () => Preset[]; setSavedPresets: (p: Preset[]) => void }) => {
    updates.push(args);
    return {
      description: 'Update Layer',
      execute: () => args.setSavedPresets(args.getSavedPresets().map(p => (p.id === args.layerId ? { ...p, content: args.content } : p))),
      undo: () => {},
    };
  },
}));
const refreshActiveSlot = vi.fn();
vi.mock('../presets/active-slot-refresh', () => ({
  refreshActiveSlot: (...a: unknown[]) => refreshActiveSlot(...a),
  slotPart: () => null,
}));

const { useLayerSourceBar, sourceBarKind, abstractRefusal } = await import('./use-layer-source-bar');

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** Motion content with one dimmer part (one travel segment). */
function motionContent(): LayerContent {
  const effect = createEffect('intensity', 'motion', []);
  effect.motion.items = [createMotionSegment('travel')];
  return { layer: 'motion', parts: [{ category: 'dimmer', effect }] };
}

/** Motion content with a dimmer and a color part. */
function twoParts(): LayerContent {
  const color = createEffect('color', 'motion', []);
  color.motion.items = [createMotionSegment('rotate')];
  return { layer: 'motion', parts: [...(motionContent().parts as never[]), { category: 'color', effect: color }] } as LayerContent;
}

const sweep: Preset = { id: 'sweep', name: 'Sweep', createdAt: '', categories: [], layer: 'motion', content: twoParts() };
const fixtures = [{ id: 1 }, { id: 2 }] as unknown as Fixture[];
/** Unsaved motion row on the edited fixtures. */
const motionRow: PresetCategory = { type: 'dimmer', label: 'fx', fixtureIds: [1, 2], channels: [], effect: createEffect('intensity', 'motion', []) };
/** Unsaved colour row (another slot). */
const colorRow: PresetCategory = { type: 'color', label: 'c', fixtureIds: [1, 2], channels: [{ channelIndex: 0, channelType: 'RED', stepValues: [255] }] };

/** Builds the bar on the Motion tab of the Intensity category. */
function setup(layer: 'steps' | 'motion' = 'motion') {
  const savedPresets = ref<Preset[]>([sweep]);
  const version = ref(0);
  const executed: Command[] = [];
  const history = { execute: (c: Command) => { c.execute(); executed.push(c); version.value++; } };
  const bar = useLayerSourceBar({
    fixtures: () => fixtures,
    category: () => 'intensity',
    layer: () => layer,
    savedPresets,
    allFixtures: () => fixtures,
    effects: () => [],
    composite: () => null,
    version: () => version.value,
    history,
  });
  return { bar, savedPresets, executed, version };
}

beforeEach(() => {
  updates.length = 0;
  activeSlotSource.mockReset().mockReturnValue('sweep');
  extractCategories.mockReset().mockReturnValue([]);
  abstractSlotState.mockReset().mockReturnValue({ ok: true, content: motionContent(), fixtureIds: [1, 2], suggestedName: 'x' });
  setLayerAssignment.mockReset();
  refreshActiveSlot.mockReset();
});

// ── State machine ────────────────────────────────────────────────────────────

describe('sourceBarKind', () => {
  it('none without a layer, linked without changes, changed with rows', () => {
    expect(sourceBarKind(null, 3)).toBe('none');
    expect(sourceBarKind(sweep, 0)).toBe('linked');
    expect(sourceBarKind(sweep, 1)).toBe('changed');
  });

  it('names the refusal reason', () => {
    expect(abstractRefusal({ ok: true, content: motionContent(), fixtureIds: [], suggestedName: '' })).toBeNull();
    expect(abstractRefusal({ ok: false, reason: 'values-differ' })).toMatch(/differ/);
    expect(abstractRefusal({ ok: false, reason: 'empty' })).toMatch(/Nothing/);
  });
});

describe('useLayerSourceBar state', () => {
  it('is none and computes no unsaved rows when no layer supplies the slot', () => {
    activeSlotSource.mockReturnValue(null);
    const { bar } = setup();
    expect(bar.kind.value).toBe('none');
    expect(extractCategories).not.toHaveBeenCalled();
  });

  it('asks for the tab slot on the edited fixtures', () => {
    const { bar } = setup();
    void bar.kind.value;
    expect(activeSlotSource).toHaveBeenCalledWith({ layer: 'motion', category: 'dimmer' }, [1, 2]);
  });

  it('is linked while only other slots changed, changed once the slot has rows', () => {
    extractCategories.mockReturnValue([colorRow]);
    const { bar, version } = setup();
    expect(bar.kind.value).toBe('linked');
    expect(bar.usage.value).toBe(3);
    extractCategories.mockReturnValue([colorRow, motionRow]);
    version.value++;
    expect(bar.kind.value).toBe('changed');
    expect(bar.changedRows.value).toEqual([motionRow]);
  });

  it('treats an unknown layer id as none', () => {
    activeSlotSource.mockReturnValue('gone');
    const { bar } = setup();
    expect(bar.kind.value).toBe('none');
  });
});

describe('useLayerSourceBar actions', () => {
  it('update re-abstracts only the edited category and merges it into the layer\'s parts', () => {
    const { bar, savedPresets, executed } = setup();
    const after = motionContent();
    abstractSlotState.mockReturnValue({ ok: true, content: after, fixtureIds: [1, 2], suggestedName: 'x' });
    expect(bar.update()).toBe(true);
    expect(abstractSlotState.mock.calls[0]!.slice(0, 2)).toEqual(['motion', ['dimmer']]);
    expect(executed).toHaveLength(1);
    expect(updates[0]!.layerId).toBe('sweep');
    expect(updates[0]!.slots).toEqual([{ layer: 'motion', category: 'dimmer' }]);
    // The edited dimmer part replaces the stored one; the color part stays.
    const parts = (savedPresets.value[0]!.content as { parts: { category: string }[] }).parts;
    expect(parts.map(p => p.category)).toEqual(['dimmer', 'color']);
    expect(parts[0]).toEqual(after.parts[0]);
  });

  it('update is refused when the values differ', () => {
    abstractSlotState.mockReturnValue({ ok: false, reason: 'values-differ', category: 'dimmer' });
    const { bar, executed } = setup();
    expect(bar.updateCheck.value).toMatch(/differ/);
    expect(bar.update()).toBe(false);
    expect(executed).toHaveLength(0);
  });

  it('save as new layer saves only the edited category without base and assigns it', () => {
    const { bar, savedPresets } = setup();
    const created = bar.saveNew()!;
    expect(created).toMatchObject({ layer: 'motion', name: 'Sweep 2' });
    expect(created.basePresetId).toBeUndefined();
    expect((created.content as { parts: unknown[] }).parts).toHaveLength(1);
    expect(savedPresets.value.map(p => p.id)).toContain(created.id);
    expect(setLayerAssignment).toHaveBeenCalledWith(created.id, [1, 2]);
  });

  it('save as variant merges the edited category and saves a patch variant of the root', () => {
    const { bar, savedPresets } = setup();
    const variant = bar.saveVariant()!;
    expect(variant).toMatchObject({ layer: 'motion', basePresetId: 'sweep', name: 'Variant 1' });
    expect(variant.content).toBeUndefined();
    expect(variant.contentPatch).toBeDefined();
    expect(savedPresets.value.map(p => p.id)).toContain(variant.id);
    expect(setLayerAssignment).toHaveBeenCalledWith(variant.id, [1, 2]);
  });

  it('reads a variant source resolved and updates it', () => {
    const { bar, savedPresets } = setup();
    savedPresets.value = [sweep, { id: 'fast', name: 'Fast', createdAt: '', categories: [], layer: 'motion', basePresetId: 'sweep', contentPatch: {} }];
    activeSlotSource.mockReturnValue('fast');
    expect(bar.source.value?.content).toEqual(sweep.content);
    expect(bar.update()).toBe(true);
    expect(updates[0]!.layerId).toBe('fast');
  });

  it('reads step gradients for the change state', () => {
    const { bar } = setup('steps');
    void bar.kind.value;
    expect(extractCategories.mock.calls[0]![4]).toEqual({ stepGradients: true });
  });

  it('discard re-applies the slot on the edited fixtures', () => {
    const { bar } = setup();
    bar.discard();
    expect(refreshActiveSlot).toHaveBeenCalledWith({ slot: { layer: 'motion', category: 'dimmer' }, fixtureIds: [1, 2] });
  });
});
