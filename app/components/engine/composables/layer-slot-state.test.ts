/**
 * Which layer supplies a slot in the active composite (`layer-slot-state.ts`,
 * plan §11): assignments over `source` rows, variants over bases, and the
 * memo per (presets, assignments, active preset) + fixture-id array.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerAssignment, LayerContent, LayerSlot } from '~/utils/layers/types';
import { effectLayer, valuesLayer } from './preset-stack.fixture';

const store = {
  savedPresets: [] as Preset[],
  activeLayers: [] as LayerAssignment[],
  selectedPresetId: null as string | null,
};
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => store }));
const { activeSlotSource, buildSlotSourceIndex, slotSourceOf } = await import('./layer-slot-state');

const COLOR: LayerSlot = { layer: 'steps', category: 'color' };
const MOTION: LayerSlot = { layer: 'motion', category: 'color' };
const source = (id: string, ids: string[], layer: 'steps' | 'motion' = 'steps'): PresetCategory =>
  ({ type: 'color', label: id, fixtureIds: ids, channels: [], source: id, layer });
const inline = (ids: string[]): PresetCategory =>
  ({ type: 'color', label: '', fixtureIds: ids, channels: [{ channelIndex: 1, channelType: 'RED', stepValues: [1] }] });

const base: Preset = { id: 'B', name: 'B', createdAt: '', categories: [source('L', ['a', 'b', 'c']), source('M', ['a', 'b'], 'motion')] };
const variant: Preset = { id: 'V', name: 'V', createdAt: '', basePresetId: 'B', categories: [inline(['c'])] };
const presets = [valuesLayer('L', 1), valuesLayer('K', 2), effectLayer('M', 'motion'), base, variant];

describe('buildSlotSourceIndex / slotSourceOf', () => {
  it('reads source rows; an inline row of a variant makes the slot its own', () => {
    const index = buildSlotSourceIndex(variant, [], presets);
    expect(slotSourceOf(index, COLOR, ['a', 'b'])).toBe('L');
    expect(slotSourceOf(index, COLOR, ['a', 'c'])).toBeNull();
    expect(slotSourceOf(index, MOTION, ['a', 'b'])).toBe('M');
    expect(slotSourceOf(index, COLOR, [])).toBeNull();
  });

  it('assignments win over the preset', () => {
    const index = buildSlotSourceIndex(base, [{ presetId: 'K', fixtureIds: ['a'] }], presets);
    expect(slotSourceOf(index, COLOR, ['a'])).toBe('K');
    expect(slotSourceOf(index, COLOR, ['a', 'b'])).toBeNull();
    expect(slotSourceOf(index, COLOR, ['b', 'c'])).toBe('L');
  });
});

describe('activeSlotSource', () => {
  it('follows the store and memoizes per state', () => {
    store.savedPresets = presets;
    store.selectedPresetId = 'B';
    store.activeLayers = [];
    const ids = ['a', 'b'];
    expect(activeSlotSource(COLOR, ids)).toBe('L');
    store.activeLayers = [{ presetId: 'K', fixtureIds: ['a', 'b'] }];
    expect(activeSlotSource(COLOR, ids)).toBe('K');
    store.selectedPresetId = null;
    store.activeLayers = [];
    expect(activeSlotSource(COLOR, ids)).toBeNull();
  });

  it('repeated calls are cheap (memo hit)', () => {
    store.savedPresets = presets;
    store.selectedPresetId = 'B';
    store.activeLayers = [];
    const ids = ['a', 'b', 'c'];
    activeSlotSource(COLOR, ids);
    const t0 = performance.now();
    for (let i = 0; i < 10000; i++) activeSlotSource(COLOR, ids);
    const perCall = (performance.now() - t0) / 10000;
    expect(perCall).toBeLessThan(0.01);
  });
});

// ── Supplied layers (lit / active state) ─────────────────────────────────────

/** Values of the fixture's color layer (one step). */
const oneStep = () => (valuesLayer('x', 1).content as Extract<LayerContent, { layer: 'steps' }>).parts[0]!.values;

describe('suppliedLayerIds', () => {
  it('counts a layer while it supplies at least one of its slots; with the active preset also its links', async () => {
    const { suppliedLayerIds } = await import('./layer-slot-state');
    // Multi-category layer S (color + motion parts' slots) under a later K on color.
    const s: Preset = {
      id: 'S', name: 'S', createdAt: '', categories: [], layer: 'steps',
      content: { layer: 'steps', parts: [{ category: 'color', values: oneStep() }, { category: 'dimmer', values: oneStep() }] },
    };
    const all = [...presets, s];
    const partly: LayerAssignment[] = [{ presetId: 'S', fixtureIds: ['a'] }, { presetId: 'K', fixtureIds: ['a'] }];
    expect([...suppliedLayerIds(partly, all)].sort()).toEqual(['K', 'S']);
    // K and another dimmer-filling layer later: S supplies nothing any more.
    const dim: Preset = { ...s, id: 'D', content: { layer: 'steps', parts: [s.content!.parts[1]!] } as never };
    const covered: LayerAssignment[] = [...partly, { presetId: 'D', fixtureIds: ['a'] }];
    expect([...suppliedLayerIds(covered, [...all, dim])].sort()).toEqual(['D', 'K']);
    // Memoized per identities.
    expect(suppliedLayerIds(partly, all)).toBe(suppliedLayerIds(partly, all));
    // With the active preset: its `source` rows count too.
    expect([...suppliedLayerIds([], presets, base)].sort()).toEqual(['L', 'M']);
  });
});
