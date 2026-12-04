/**
 * Preset stack against the real layer modules (package A): apply a layer
 * composite, capture the programmer with `extractCategories`, and check that
 * unsaved changes are empty against the composite and that the save helper
 * links the slot back to the layer. Plus timings on a 200-fixture rig.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Effect } from '~/utils/effects/types';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment, LayerContent } from '~/utils/layers/types';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import { chaser, fixture, layerPreset } from '~/utils/layers/test-helpers';
import { extractCategories } from './preset-diff';
import { applyActiveState, type PresetActivationContext } from './preset-transition';
import { resolveActive } from './preset-stack';
import { linkUnchangedLayerSlots } from './preset-layer-links';

// The live-op module pulls in the stores (import cycle outside a Nuxt app).
vi.mock('~/composables/live-ops/color-override-ops', () => ({ forgetColorOverride: () => {} }));

/** Values layer: RED/GREEN two-step chase. */
function valuesLayer(): Preset {
  const { stepValues: _s, ...timing } = chaser([0, 0]);
  const content: LayerContent = { layer: 'steps', parts: [{ category: 'color', values: { steps: [{ RED: 255, GREEN: 0 }, { RED: 0, GREEN: 255 }], chaser: timing } }] };
  return layerPreset('L', content, 'Red/Green');
}

/** Color motion layer (one travel segment). */
function motionLayer(): Preset {
  const effect = createEffect('color', 'motion', [], 'mfx');
  effect.motion.items = [createMotionSegment('travel', { id: 'seg' })];
  return layerPreset('M', { layer: 'motion', parts: [{ category: 'color', effect }] }, 'Travel');
}

/** Plain context over arrays. */
function makeCtx(presets: Preset[], fixtures: Fixture[]) {
  const state = { effects: [] as Effect[], selected: null as string | null, layers: [] as LayerAssignment[] };
  const ctx: PresetActivationContext = {
    savedPresets: presets,
    flatFixtures: fixtures,
    getEffects: () => state.effects,
    setEffects: (next) => { state.effects = next; },
    getSelectedPresetId: () => state.selected,
    setSelectedPresetId: (id) => { state.selected = id; },
    getActiveLayers: () => state.layers,
    setActiveLayers: (next) => { state.layers = next; },
    triggerCanvasSync: () => {},
  };
  return { ctx, state };
}

/** Rig of `n` RGB + dimmer fixtures in a row. */
const rig = (n: number) => Array.from({ length: n }, (_, i) => fixture(`f${i}`, i, 0, ['DIMMER', 'RED', 'GREEN', 'BLUE']));

describe('preset stack with the real layer modules', () => {
  it('applied layers are not unsaved changes and are linked when saving', () => {
    const fixtures = rig(4);
    const ids = fixtures.map(f => f.id);
    const presets = [valuesLayer(), motionLayer()];
    const { ctx, state } = makeCtx(presets, fixtures);
    const assignments: LayerAssignment[] = [{ presetId: 'L', fixtureIds: ids }, { presetId: 'M', fixtureIds: ids }];
    applyActiveState(ctx, null, assignments);

    const composite = resolveActive(null, state.layers, presets, fixtures);
    expect(extractCategories(fixtures, state.effects, composite)).toEqual([]);

    const rows = extractCategories(fixtures, state.effects, null);
    const linked = linkUnchangedLayerSlots(rows, state.layers, presets, fixtures);
    expect(linked.map(r => [r.source, r.layer, r.fixtureIds])).toEqual([
      ['L', 'steps', ids],
      ['M', 'motion', ids],
    ]);
  });

  it('timings on a 200-fixture rig (real materialization)', () => {
    const fixtures = rig(200);
    const ids = fixtures.map(f => f.id);
    const presets = [valuesLayer(), motionLayer()];
    const assignments: LayerAssignment[] = [{ presetId: 'L', fixtureIds: ids.slice(0, 100) }, { presetId: 'M', fixtureIds: ids }];
    const time = (n: number, fn: () => void) => {
      const t0 = performance.now();
      for (let i = 0; i < n; i++) fn();
      return (performance.now() - t0) / n;
    };
    const cold = time(1, () => resolveActive(null, assignments, presets, fixtures));
    const warm = time(1000, () => resolveActive(null, assignments, presets, fixtures));
    const { ctx } = makeCtx(presets, fixtures);
    let flip = false;
    const transition = time(20, () => {
      flip = !flip;
      applyActiveState(ctx, null, flip ? assignments : []);
    });
    console.info(`[perf] real materialize, 200 fixtures: composite cold ${cold.toFixed(2)}ms, memo hit ${(warm * 1000).toFixed(1)}µs, layer transition ${transition.toFixed(2)}ms`);
    expect(warm).toBeLessThan(1);
  });
});

// ── Multi-category layers and variants ───────────────────────────────────────

/** One-step values part of `category` (channel type → value). */
function part(category: 'color' | 'dimmer', values: Record<string, number>) {
  const { stepValues: _s, ...timing } = chaser([0]);
  return { category, values: { steps: [values], chaser: timing } };
}

/** Values layer with the given parts. */
const scene = (id: string, parts: ReturnType<typeof part>[]): Preset => layerPreset(id, { layer: 'steps', parts } as LayerContent, id);

/** Step-0 value of a channel type in the composite's rows of `category` for fixture `id`. */
function valueIn(composite: Preset | null, category: string, id: string, type: string): number | undefined {
  for (const row of composite?.categories ?? []) {
    if (row.type !== category || !row.fixtureIds.includes(id)) continue;
    const snap = row.channels.find(c => c.channelType === type);
    if (snap) return snap.stepValues[0];
  }
  return undefined;
}

describe('multi-category layers in the composite', () => {
  it('replaces per slot: a later single-category layer wins its slot, the older layer keeps its other slot', () => {
    const fixtures = rig(2);
    const warm = scene('warm', [part('color', { RED: 255 }), part('dimmer', { DIMMER: 100 })]);
    const blue = scene('blue', [part('color', { BLUE: 255 })]);
    const presets = [warm, blue];
    const { ctx, state } = makeCtx(presets, fixtures);
    applyActiveState(ctx, null, [{ presetId: 'warm', fixtureIds: ['f0', 'f1'] }, { presetId: 'blue', fixtureIds: ['f0'] }]);
    const composite = resolveActive(null, state.layers, presets, fixtures);
    expect(valueIn(composite, 'color', 'f0', 'BLUE')).toBe(255);
    expect(valueIn(composite, 'color', 'f0', 'RED')).toBe(0);
    expect(valueIn(composite, 'dimmer', 'f0', 'DIMMER')).toBe(100);
    expect(valueIn(composite, 'color', 'f1', 'RED')).toBe(255);
    // Nothing unsaved against the composite.
    expect(extractCategories(fixtures, state.effects, composite)).toEqual([]);
  });

  it('two multi-category layers: the later one wins every slot both fill', () => {
    const fixtures = rig(1);
    const a = scene('a', [part('color', { RED: 255 }), part('dimmer', { DIMMER: 50 })]);
    const b = scene('b', [part('color', { GREEN: 255 }), part('dimmer', { DIMMER: 200 })]);
    const composite = resolveActive(null, [{ presetId: 'a', fixtureIds: ['f0'] }, { presetId: 'b', fixtureIds: ['f0'] }], [a, b], fixtures);
    expect(valueIn(composite, 'color', 'f0', 'GREEN')).toBe(255);
    expect(valueIn(composite, 'color', 'f0', 'RED')).toBe(0);
    expect(valueIn(composite, 'dimmer', 'f0', 'DIMMER')).toBe(200);
  });

  it('a layer variant materializes its base with the patch applied, and follows base edits', async () => {
    const { buildLayerVariant } = await import('~/utils/layers/variants');
    const fixtures = rig(1);
    const base = scene('base', [part('color', { RED: 255 }), part('dimmer', { DIMMER: 100 })]);
    const dimmed = buildLayerVariant({ base, content: { layer: 'steps', parts: [part('color', { RED: 255 }), part('dimmer', { DIMMER: 20 })] } as LayerContent, allPresets: [base], id: 'v', name: 'Dimmed', createdAt: '' })!;
    const assignments: LayerAssignment[] = [{ presetId: 'v', fixtureIds: ['f0'] }];
    const c1 = resolveActive(null, assignments, [base, dimmed], fixtures);
    expect(valueIn(c1, 'color', 'f0', 'RED')).toBe(255);
    expect(valueIn(c1, 'dimmer', 'f0', 'DIMMER')).toBe(20);
    // The base turns green: the variant follows, keeping its own dimmer.
    const greenBase = scene('base', [part('color', { GREEN: 255 }), part('dimmer', { DIMMER: 100 })]);
    const c2 = resolveActive(null, assignments, [greenBase, dimmed], fixtures);
    expect(valueIn(c2, 'color', 'f0', 'GREEN')).toBe(255);
    expect(valueIn(c2, 'dimmer', 'f0', 'DIMMER')).toBe(20);
    // Without its base the variant applies nothing.
    expect(resolveActive(null, assignments, [dimmed], fixtures)).toBeNull();
  });
});

