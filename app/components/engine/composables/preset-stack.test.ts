/**
 * The composite of preset + layer assignments (preset-layers plan §3.1):
 * fast path, memoization, per-slot merge, `source` rows, the scene rule and
 * per-slot claims when applying. `~/utils/layers/*` is mocked (package A).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerAssignment } from '~/utils/layers/types';
import { applyPreset, stopPreset } from './preset-apply';
import { resolvePreset } from './preset-resolve';
import { LAYERS_ONLY_PRESET_ID, resolveActive } from './preset-stack';
import { clearSlotsFilledBy } from './preset-slots';
import {
  channelRow, effect, effectLayer, effectRow, fakeLayerSlotsOf, fakeMaterialize, fixture, preset, valuesLayer,
} from './preset-stack.fixture';

const materialize = vi.hoisted(() => ({ fn: null as null | ((...a: unknown[]) => unknown) }));
vi.mock('~/utils/layers/materialize', () => ({
  materializeLayer: vi.fn((...args: unknown[]) => materialize.fn!(...args)),
}));
vi.mock('~/utils/layers/slots', () => ({
  layerSlotsOf: (p: Parameters<typeof fakeLayerSlotsOf>[0]) => fakeLayerSlotsOf(p),
  fillsSlot: (p: Parameters<typeof fakeLayerSlotsOf>[0], s: { layer: string; category: string }) => fakeLayerSlotsOf(p).some(x => x.layer === s.layer && x.category === s.category),
}));
const { materializeLayer } = await import('~/utils/layers/materialize');
const materializeSpy = vi.mocked(materializeLayer);

beforeEach(() => {
  materialize.fn = fakeMaterialize as (...a: unknown[]) => unknown;
  materializeSpy.mockClear();
});

// ── Fast path ────────────────────────────────────────────────────────────────

describe('resolveActive fast path', () => {
  it('returns the very object of resolvePreset without materializing (plain and variant)', () => {
    const base = preset('base', [channelRow('color', ['a'], 255)]);
    const variant = preset('v', [channelRow('dimmer', ['a'], 100)], { basePresetId: 'base' });
    const presets = [base, variant];
    const fixtures = [fixture('a')];
    expect(resolveActive(base, [], presets, fixtures)).toBe(resolvePreset(base, presets));
    expect(resolveActive(variant, [], presets, fixtures)).toBe(resolvePreset(variant, presets));
    expect(resolveActive(null, [], presets, fixtures)).toBeNull();
    expect(materializeSpy).not.toHaveBeenCalled();
  });
});

// ── Memoization ──────────────────────────────────────────────────────────────

describe('resolveActive memoization', () => {
  const p = preset('p', [channelRow('color', ['a', 'b'], 255)]);
  const layer = valuesLayer('L', 10);

  it('does not re-materialize for the same presets, assignments and layout', () => {
    const presets = [p, layer];
    const fixtures = [fixture('a'), fixture('b', 1)];
    const assignments: LayerAssignment[] = [{ presetId: 'L', fixtureIds: ['a'] }];
    const first = resolveActive(p, assignments, presets, fixtures);
    expect(materializeSpy).toHaveBeenCalledTimes(1);
    const second = resolveActive(p, assignments, presets, fixtures);
    expect(second).toBe(first);
    expect(materializeSpy).toHaveBeenCalledTimes(1);
  });

  it('recomputes when the assignments array or the fixture layout changes', () => {
    const presets = [p, layer];
    const fixtures = [fixture('a'), fixture('b', 1)];
    const assignments: LayerAssignment[] = [{ presetId: 'L', fixtureIds: ['a'] }];
    resolveActive(p, assignments, presets, fixtures);
    resolveActive(p, [...assignments], presets, fixtures);
    expect(materializeSpy).toHaveBeenCalledTimes(2);
    (fixtures[1]!.fixturePosition as { x: number }).x = 5;
    resolveActive(p, assignments, presets, fixtures);
    expect(materializeSpy).toHaveBeenCalledTimes(3);
  });
});

// ── Merge per slot ───────────────────────────────────────────────────────────

describe('resolveActive merge', () => {
  it('a values assignment replaces the color values of its fixtures only', () => {
    const motion = effect('m', 'color', 'motion');
    const p = preset('p', [channelRow('color', ['a', 'b'], 255), channelRow('dimmer', ['a', 'b'], 200), effectRow(motion, ['a', 'b'])]);
    const presets = [p, valuesLayer('L', 10)];
    const out = resolveActive(p, [{ presetId: 'L', fixtureIds: ['a'] }], presets, [fixture('a'), fixture('b', 1)])!;
    const color = out.categories.filter(r => r.type === 'color' && !r.effect);
    expect(color.map(r => [r.fixtureIds, r.channels[0]!.stepValues, r.layer])).toEqual([
      [['b'], [255], undefined],
      [['a'], [10], 'steps'],
    ]);
    // Dimmer values and the color motion stay as in the preset.
    expect(out.categories.find(r => r.type === 'dimmer')!.fixtureIds).toEqual(['a', 'b']);
    expect(out.categories.find(r => r.effect?.id === 'm')!.fixtureIds).toEqual(['a', 'b']);
    // The preset itself is not touched.
    expect(p.categories[0]!.fixtureIds).toEqual(['a', 'b']);
  });

  it('a motion assignment replaces only the motion slot', () => {
    const motion = effect('m', 'color', 'motion');
    const texture = effect('t', 'color', 'texture');
    const p = preset('p', [channelRow('color', ['a'], 255), effectRow(motion, ['a']), effectRow(texture, ['a'])]);
    const presets = [p, effectLayer('M', 'motion')];
    const out = resolveActive(p, [{ presetId: 'M', fixtureIds: ['a'] }], presets, [fixture('a')])!;
    expect(out.categories.map(r => r.effect?.id ?? 'values')).toEqual(['values', 't', 'M:fx']);
    expect(out.categories.at(-1)!.layer).toBe('motion');
  });

  it('layers alone give a composite; unknown presets and fixtures are ignored', () => {
    const presets = [valuesLayer('L', 10)];
    const out = resolveActive(null, [{ presetId: 'L', fixtureIds: ['a', 'gone'] }, { presetId: 'missing', fixtureIds: ['a'] }], presets, [fixture('a')])!;
    expect(out.id).toBe(LAYERS_ONLY_PRESET_ID);
    expect(out.categories.map(r => r.fixtureIds)).toEqual([['a']]);
    expect(resolveActive(null, [{ presetId: 'missing', fixtureIds: ['a'] }], presets, [fixture('a')])).toBeNull();
  });

  it('materializes source rows and keeps their layer through a variant', () => {
    const base = preset('base', [channelRow('dimmer', ['a'], 200), { type: 'color', label: 'L', fixtureIds: ['a'], channels: [], source: 'L', layer: 'steps' }]);
    const variant = preset('v', [channelRow('dimmer', ['a'], 100)], { basePresetId: 'base' });
    const presets = [base, variant, valuesLayer('L', 10)];
    const out = resolveActive(variant, [], presets, [fixture('a')])!;
    const color = out.categories.find(r => r.type === 'color')!;
    expect(color.channels[0]!.stepValues).toEqual([10]);
    expect(color.layer).toBe('steps');
    expect(out.categories.find(r => r.type === 'dimmer')!.channels[0]!.stepValues).toEqual([100]);
  });
});

// ── Scene rule ───────────────────────────────────────────────────────────────

describe('clearSlotsFilledBy', () => {
  it('clears assignments in slots the preset fills and keeps the others', () => {
    const presets = [valuesLayer('L', 10), effectLayer('M', 'motion')];
    const p = preset('p', [channelRow('color', ['a'], 255)]);
    const assignments: LayerAssignment[] = [{ presetId: 'L', fixtureIds: ['a', 'b'] }, { presetId: 'M', fixtureIds: ['a'] }];
    expect(clearSlotsFilledBy(assignments, p, presets)).toEqual([{ presetId: 'L', fixtureIds: ['b'] }, { presetId: 'M', fixtureIds: ['a'] }]);
    const dimmerOnly = preset('d', [channelRow('dimmer', ['a'], 255)]);
    expect(clearSlotsFilledBy(assignments, dimmerOnly, presets)).toBe(assignments);
  });
});

// ── Per-slot claims ──────────────────────────────────────────────────────────

describe('applying a composite claims per slot', () => {
  it('a motion-only layer row keeps the texture effect and the channel values of its fixture', () => {
    const fixtures = [fixture('a')];
    fixtures[0]!.channels[1]!.chaserConfig.stepValues = [77];
    const texture = { ...effect('t', 'color', 'texture'), fixtureIds: ['a'] };
    const composite = resolveActive(null, [{ presetId: 'M', fixtureIds: ['a'] }], [effectLayer('M', 'motion')], fixtures)!;
    const applied = applyPreset(composite, fixtures, [texture]);
    expect(applied.map(e => `${e.id}:${e.layer}`)).toEqual(['t:texture', 'M:fx:motion']);
    expect(fixtures[0]!.channels[1]!.chaserConfig.stepValues).toEqual([77]);
    const stopped = stopPreset(composite, fixtures, applied);
    expect(stopped.map(e => e.id)).toEqual(['t']);
    expect(fixtures[0]!.channels[1]!.chaserConfig.stepValues).toEqual([77]);
  });

  it('rows without layer still claim every layer of their category', () => {
    const fixtures = [fixture('a')];
    const texture = { ...effect('t', 'color', 'texture'), fixtureIds: ['a'] };
    const p = preset('p', [channelRow('color', ['a'], 255)]);
    expect(applyPreset(p, fixtures, [texture])).toEqual([]);
  });
});
