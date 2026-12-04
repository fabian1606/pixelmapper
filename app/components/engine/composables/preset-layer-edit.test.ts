/**
 * Usage counts and slot edits inside a preset (plan §11, `preset-layer-edit.ts`)
 * against the real layer modules.
 */
import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerSlot } from '~/utils/layers/types';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import { chaser, fixture, layerPreset } from '~/utils/layers/test-helpers';
import { clearSlot, detachSlot, layerUsage, layerUsageCounts, setSlotSource, slotRows } from './preset-layer-links';

const fixtures: Fixture[] = [0, 1, 2].map(i => fixture(`f${i}`, i, 0, ['DIMMER', 'RED']));
const COLOR: LayerSlot = { layer: 'steps', category: 'color' };
const MOTION: LayerSlot = { layer: 'motion', category: 'color' };

/** Color values layer: RED = `red`. */
function redLayer(id: string, red: number): Preset {
  const { stepValues: _s, ...timing } = chaser([0]);
  return layerPreset(id, { layer: 'steps', category: 'color', values: { steps: [{ RED: red }], chaser: timing } });
}

/** Color motion layer (one travel segment). */
function motionLayer(id: string): Preset {
  const effect = createEffect('color', 'motion', [], `${id}-fx`);
  effect.motion.items = [createMotionSegment('travel', { id: 'seg' })];
  return layerPreset(id, { layer: 'motion', category: 'color', effect });
}

/** Inline color row (RED = `red`) and dimmer row on `ids`. */
const colorRow = (ids: string[], red: number): PresetCategory =>
  ({ type: 'color', label: 'c', fixtureIds: ids, channels: [{ channelIndex: 1, channelType: 'RED', stepValues: [red] }] });
const dimmerRow = (ids: string[]): PresetCategory =>
  ({ type: 'dimmer', label: 'd', fixtureIds: ids, channels: [{ channelIndex: 0, channelType: 'DIMMER', stepValues: [255] }] });
const sourceRow = (id: string, ids: string[], layer: 'steps' | 'motion' = 'steps'): PresetCategory =>
  ({ type: 'color', label: id, fixtureIds: ids, channels: [], source: id, layer });

const preset = (id: string, categories: PresetCategory[]): Preset => ({ id, name: id, createdAt: '', categories });

describe('layerUsage / layerUsageCounts', () => {
  const presets = [
    redLayer('L', 10),
    motionLayer('M'),
    preset('a', [sourceRow('L', ['f0']), sourceRow('L', ['f1']), sourceRow('M', ['f0'], 'motion')]),
    preset('b', [sourceRow('L', ['f2'])]),
    preset('c', [colorRow(['f0'], 1)]),
  ];

  it('lists the presets that reference a layer', () => {
    expect(layerUsage('L', presets).map(p => p.id)).toEqual(['a', 'b']);
    expect(layerUsage('M', presets).map(p => p.id)).toEqual(['a']);
    expect(layerUsage('X', presets)).toEqual([]);
  });

  it('counts presets once and is memoized on the array identity', () => {
    const counts = layerUsageCounts(presets);
    expect([...counts]).toEqual([['L', 2], ['M', 1]]);
    expect(layerUsageCounts(presets)).toBe(counts);
    expect(layerUsageCounts([...presets])).not.toBe(counts);
  });
});

describe('slot edits', () => {
  const presets = [redLayer('L', 10), redLayer('K', 20), motionLayer('M')];

  it('setSlotSource replaces the slot on the fixtures and leaves other slots alone', () => {
    const p = preset('p', [colorRow(['f0', 'f1'], 5), dimmerRow(['f0', 'f1'])]);
    const rows = setSlotSource(p, COLOR, ['f0'], 'L', presets, fixtures);
    expect(rows).toEqual([colorRow(['f1'], 5), dimmerRow(['f0', 'f1']), { ...sourceRow('L', ['f0']), label: 'L' }]);
    // The preset itself is untouched (rows are new).
    expect(p.categories[0]!.fixtureIds).toEqual(['f0', 'f1']);
  });

  it('setSlotSource extends a source row of the same layer and moves fixtures from another layer', () => {
    const p = preset('p', [sourceRow('L', ['f0']), sourceRow('K', ['f1', 'f2'])]);
    const rows = setSlotSource(p, COLOR, ['f1'], 'L', presets, fixtures);
    expect(rows.map(r => [r.source, r.fixtureIds])).toEqual([['L', ['f0', 'f1']], ['K', ['f2']]]);
  });

  it('setSlotSource ignores a layer of another slot', () => {
    const p = preset('p', [colorRow(['f0'], 5)]);
    expect(setSlotSource(p, COLOR, ['f0'], 'M', presets, fixtures)).toEqual(p.categories);
  });

  it('detachSlot inlines the layer content for the fixtures and keeps the link for the rest', () => {
    const p = preset('p', [sourceRow('L', ['f0', 'f1']), dimmerRow(['f0'])]);
    const rows = detachSlot(p, COLOR, ['f1'], presets, fixtures);
    // The link keeps its place, the inlined copy follows it.
    expect(rows[0]).toEqual(sourceRow('L', ['f0']));
    expect(rows[1]).toMatchObject({ type: 'color', fixtureIds: ['f1'], layer: 'steps', channels: [{ channelType: 'RED', stepValues: [10] }] });
    expect(rows[1]!.source).toBeUndefined();
    expect(rows[2]).toEqual(dimmerRow(['f0']));
  });

  it('detachSlot of a motion layer keeps the frame of the whole row', () => {
    const p = preset('p', [sourceRow('M', ['f0', 'f1', 'f2'], 'motion')]);
    const whole = detachSlot(p, MOTION, ['f0', 'f1', 'f2'], presets, fixtures)[0]!;
    const part = detachSlot(p, MOTION, ['f2'], presets, fixtures).find(r => !r.source)!;
    expect(part.fixtureIds).toEqual(['f2']);
    expect(part.effect!.motion.items[0]!.origin).toEqual(whole.effect!.motion.items[0]!.origin);
  });

  it('clearSlot removes inline and source rows of the slot on the fixtures', () => {
    const p = preset('p', [colorRow(['f0', 'f1'], 5), sourceRow('L', ['f2']), dimmerRow(['f0'])]);
    expect(clearSlot(p, COLOR, ['f0', 'f2'], presets, fixtures)).toEqual([colorRow(['f1'], 5), dimmerRow(['f0'])]);
  });

  it('slotRows narrows the slot rows of a resolved preset to the fixtures', () => {
    const resolved = preset('p', [colorRow(['f0', 'f1'], 5), dimmerRow(['f0']), sourceRow('L', ['f2'])]);
    expect(slotRows(resolved, COLOR, ['f1', 'f2'])).toEqual([colorRow(['f1'], 5)]);
  });
});
