/**
 * Step gradients through a values layer (preset-layers plan §2.2, §4.2):
 * a gradient programmed on one fixture subset is saved as a values layer
 * from the unsaved changes, applied to another subset, and re-baked there.
 * Runs against the real layer modules and the engine's own bake
 * (`applyEffectGradients`, called here where the engine store would).
 */
import { describe, expect, it, vi } from 'vitest';
import type { Effect } from '~/utils/effects/types';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import { createEffect } from '~/utils/effects/defaults';
import { applyEffectGradients } from '~/utils/effects/gradient-bake';
import { abstractLayer } from '~/utils/layers/abstract';
import { fixture, layerPreset } from '~/utils/layers/test-helpers';
import { extractCategories } from './preset-diff';
import { applyActiveState, type PresetActivationContext } from './preset-transition';
import { resolveActive } from './preset-stack';
import { linkUnchangedLayerSlots } from './preset-layer-links';

// The live-op module pulls in the stores (import cycle outside a Nuxt app).
vi.mock('~/composables/live-ops/color-override-ops', () => ({ forgetColorOverride: () => {} }));

/** Eight RGB + dimmer fixtures in a row at x = 0…7. */
const rig = () => Array.from({ length: 8 }, (_, i) => fixture(`f${i}`, i, 0, ['DIMMER', 'RED', 'GREEN', 'BLUE']));

/** Color `steps` effect with one step-0 gradient RED 0 → 255 from x0 to x1 over `ids`. */
function gradientEffect(ids: string[], x0: number, x1: number): Effect {
  const effect = createEffect('color', 'steps', ids, 'gfx');
  effect.gradients = [{
    stepIndex: 0,
    from: { x: x0, y: 0 },
    to: { x: x1, y: 0 },
    stops: [{ pos: 0, values: { RED: 0, GREEN: 0, BLUE: 0 } }, { pos: 1, values: { RED: 255, GREEN: 0, BLUE: 0 } }],
    fixtureIds: [...ids],
  }];
  return effect;
}

/** RED step-0 value of each fixture. */
const reds = (fixtures: readonly Fixture[]) => fixtures.map(f => f.channels[1]!.chaserConfig.stepValues[0]);

/** Plain activation context over arrays. */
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

describe('step gradients through a values layer', () => {
  it('saves a programmed gradient as a layer and re-bakes it on another subset', () => {
    const fixtures = rig();
    const source = fixtures.slice(0, 4);
    const target = fixtures.slice(4);
    const sourceIds = source.map(f => String(f.id));
    const programmed = gradientEffect(sourceIds, 0, 3);
    applyEffectGradients([programmed], fixtures);
    expect(reds(source)).toEqual([0, 85, 170, 255]);

    // Without the gradient row the baked values just differ (the gap).
    const plain = extractCategories(source, [programmed], null);
    expect(abstractLayer({ layer: 'steps', category: 'color', rows: plain, fixtures })).toEqual({ ok: false, reason: 'values-differ', category: 'color' });

    // The unsaved changes carry the gradient row; the layer stores it in frame coordinates.
    const rows = extractCategories(source, [programmed], null, undefined, { stepGradients: true });
    expect(rows.some(r => r.effect?.gradients?.length)).toBe(true);
    const result = abstractLayer({ layer: 'steps', category: 'color', rows, fixtures });
    if (!result.ok) throw new Error(`abstractLayer failed: ${result.reason}`);
    expect(result.content.layer === 'steps' && result.content.parts[0]!.values.gradients?.length).toBe(1);
    const layer = layerPreset('G', result.content, 'Red ramp');

    // Applied to the other four fixtures: the same ramp across them.
    const presets = [layer];
    const { ctx, state } = makeCtx(presets, fixtures);
    const targetIds = target.map(f => f.id);
    applyActiveState(ctx, null, [{ presetId: 'G', fixtureIds: targetIds }]);
    const gradientFx = state.effects.find(e => e.gradients?.length);
    expect(gradientFx?.fixtureIds).toEqual(targetIds);
    expect(reds(target)).toEqual([0, 85, 170, 255]);
    // The engine's bake of the applied gradient row changes nothing further.
    expect(applyEffectGradients(state.effects, fixtures)).toBe(false);
    expect(reds(target)).toEqual([0, 85, 170, 255]);

    // Not an unsaved change against the composite, and saved back as a link.
    const composite = resolveActive(null, state.layers, presets, fixtures);
    expect(extractCategories(target, state.effects, composite, undefined, { stepGradients: true })).toEqual([]);
    const captured = extractCategories(target, state.effects, null);
    const linked = linkUnchangedLayerSlots(captured, state.layers, presets, fixtures);
    expect(linked.filter(r => r.type === 'color').map(r => [r.source, r.fixtureIds])).toEqual([['G', targetIds]]);
  });

  it('a reversed target bakes the ramp the other way', () => {
    const fixtures = rig();
    const source = fixtures.slice(0, 4);
    const programmed = gradientEffect(source.map(f => String(f.id)), 3, 0);
    applyEffectGradients([programmed], fixtures);
    const rows = extractCategories(source, [programmed], null, undefined, { stepGradients: true });
    const result = abstractLayer({ layer: 'steps', category: 'color', rows, fixtures });
    if (!result.ok) throw new Error(result.reason);
    const presets = [layerPreset('G', result.content)];
    const { ctx } = makeCtx(presets, fixtures);
    applyActiveState(ctx, null, [{ presetId: 'G', fixtureIds: fixtures.slice(4).map(f => f.id) }]);
    expect(reds(fixtures.slice(4))).toEqual([255, 170, 85, 0]);
  });

  it('ordinary presets keep gradients baked into their channel rows', () => {
    const fixtures = rig();
    const ids = fixtures.slice(0, 4).map(f => String(f.id));
    const programmed = gradientEffect(ids, 0, 3);
    applyEffectGradients([programmed], fixtures);
    const captured = extractCategories(fixtures, [programmed], null);
    expect(captured.every(r => !r.effect)).toBe(true);
  });
});
