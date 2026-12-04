/**
 * The shared transition (preset-layers plan §3.3) on a plain activation
 * context: one effect write per transition, the scene rule on preset change,
 * the no-layers fast path, and a timing sanity check for a ~200-fixture rig.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Effect } from '~/utils/effects/types';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { applyActivePreset, applyActiveState, type PresetActivationContext } from './preset-transition';
import { resolveActive } from './preset-stack';
import { channelRow, effectLayer, fakeLayerSlotsOf, fakeMaterialize, fixture, preset, valuesLayer } from './preset-stack.fixture';

vi.mock('~/utils/layers/materialize', () => ({ materializeLayer: vi.fn() }));
// The live-op module pulls in the stores (import cycle outside a Nuxt app).
vi.mock('~/composables/live-ops/color-override-ops', () => ({ forgetColorOverride: () => {} }));
vi.mock('~/utils/layers/slots', () => ({
  layerSlotsOf: (p: Parameters<typeof fakeLayerSlotsOf>[0]) => fakeLayerSlotsOf(p),
  fillsSlot: (p: Parameters<typeof fakeLayerSlotsOf>[0], s: { layer: string; category: string }) => fakeLayerSlotsOf(p).some(x => x.layer === s.layer && x.category === s.category),
}));
const { materializeLayer } = await import('~/utils/layers/materialize');
const materializeSpy = vi.mocked(materializeLayer);

beforeEach(() => {
  materializeSpy.mockReset();
  materializeSpy.mockImplementation(fakeMaterialize);
});

/** Plain context with counters. */
function makeCtx(presets: Preset[], fixtures: Fixture[]) {
  const state = { effects: [] as Effect[], selected: null as string | null, layers: [] as LayerAssignment[], writes: 0, syncs: 0 };
  const ctx: PresetActivationContext = {
    savedPresets: presets,
    flatFixtures: fixtures,
    getEffects: () => state.effects,
    setEffects: (next) => { state.effects = next; state.writes++; },
    getSelectedPresetId: () => state.selected,
    setSelectedPresetId: (id) => { state.selected = id; },
    getActiveLayers: () => state.layers,
    setActiveLayers: (next) => { state.layers = next; },
    triggerCanvasSync: () => { state.syncs++; },
  };
  return { ctx, state };
}

describe('applyActiveState', () => {
  it('applies a motion layer with one effect write and one sync, sets state synchronously', () => {
    const { ctx, state } = makeCtx([effectLayer('M', 'motion')], [fixture('a')]);
    applyActiveState(ctx, null, [{ presetId: 'M', fixtureIds: ['a'] }]);
    expect(state.writes).toBe(1);
    expect(state.syncs).toBe(1);
    expect(state.effects.map(e => e.id)).toEqual(['M:fx']);
    expect(state.layers).toEqual([{ presetId: 'M', fixtureIds: ['a'] }]);
    // Removing it stops the previous composite.
    applyActiveState(ctx, null, []);
    expect(state.effects).toEqual([]);
    expect(state.layers).toEqual([]);
  });

  it('activating a preset clears the assignments in the slots it fills', () => {
    const p = preset('p', [channelRow('color', ['a'], 255)]);
    const fixtures = [fixture('a')];
    const { ctx, state } = makeCtx([p, valuesLayer('L', 10), effectLayer('M', 'motion')], fixtures);
    applyActiveState(ctx, null, [{ presetId: 'L', fixtureIds: ['a'] }, { presetId: 'M', fixtureIds: ['a'] }]);
    expect(fixtures[0]!.channels[1]!.chaserConfig.stepValues).toEqual([10]);
    applyActivePreset(ctx, 'p');
    expect(state.layers).toEqual([{ presetId: 'M', fixtureIds: ['a'] }]);
    expect(state.selected).toBe('p');
    expect(fixtures[0]!.channels[1]!.chaserConfig.stepValues).toEqual([255]);
    expect(state.effects.map(e => e.id)).toEqual(['M:fx']);
  });

  it('without layers does the work of before: no materialization, selected id set in a microtask', async () => {
    const p = preset('p', [channelRow('color', ['a'], 255)]);
    const { ctx, state } = makeCtx([p], [fixture('a')]);
    applyActivePreset(ctx, 'p');
    expect(state.selected).toBeNull();
    await Promise.resolve();
    expect(state.selected).toBe('p');
    expect(state.syncs).toBe(1);
    expect(materializeSpy).not.toHaveBeenCalled();
  });
});

// ── Timing sanity (report numbers, generous bounds) ──────────────────────────

describe('timing on a 200-fixture rig', () => {
  it('fast path and memoized composite stay cheap', () => {
    const fixtures = Array.from({ length: 200 }, (_, i) => fixture(`f${i}`, i));
    const ids = fixtures.map(f => String(f.id));
    const p = preset('p', [channelRow('color', ids, 255), channelRow('dimmer', ids, 200)]);
    const presets = [p, valuesLayer('L', 10), effectLayer('M', 'motion')];
    const assignments: LayerAssignment[] = [{ presetId: 'L', fixtureIds: ids.slice(0, 100) }, { presetId: 'M', fixtureIds: ids }];
    const time = (n: number, fn: () => void) => {
      const t0 = performance.now();
      for (let i = 0; i < n; i++) fn();
      return (performance.now() - t0) / n;
    };
    const fast = time(1000, () => resolveActive(p, [], presets, fixtures));
    const cold = time(1, () => resolveActive(p, assignments, presets, fixtures));
    const warm = time(1000, () => resolveActive(p, assignments, presets, fixtures));
    const { ctx } = makeCtx(presets, fixtures);
    const applyFast = time(50, () => applyActivePreset(ctx, 'p'));
    console.info(`[perf] 200 fixtures: fast path ${(fast * 1000).toFixed(1)}µs, composite cold ${cold.toFixed(2)}ms, memo hit ${(warm * 1000).toFixed(1)}µs, preset transition (no layers) ${applyFast.toFixed(2)}ms`);
    expect(warm).toBeLessThan(1);
    expect(fast).toBeLessThan(1);
  });
});
