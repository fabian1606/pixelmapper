/**
 * Regression tests from the logic review of the presets-and-layers feature
 * (preset-layers plan). Each case pins one defect that was found and fixed.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Effect } from '~/utils/effects/types';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerAssignment, LayerContent, LegacyLayerContent } from '~/utils/layers/types';
import { createEffect } from '~/utils/effects/defaults';
import { applyEffectGradients } from '~/utils/effects/gradient-bake';
import { fixture } from '~/utils/layers/test-helpers';
import { extractCategories } from './preset-diff';
import { resolveActive } from './preset-stack';
import { applyActivePreset, type PresetActivationContext } from './preset-transition';
import type { ReplayContext } from '../commands/serializable-command';
import type { EffectsHost } from '../commands/set-effect-command';

// The live-op module pulls in the stores (import cycle outside a Nuxt app).
vi.mock('~/composables/live-ops/color-override-ops', () => ({ forgetColorOverride: () => {} }));
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => { throw new Error('no store in tests'); } }));
vi.mock('~/stores/live-bus-store', () => ({ useLiveBusStore: () => { throw new Error('no store in tests'); } }));
vi.mock('./use-history', () => ({ persistChange: () => {} }));

// Registers the replay commands (as the engine store does).
await import('../commands/preset-commands');
const { commandFromPayload } = await import('../commands/serializable-command');

/** Eight RGB + dimmer fixtures in a row at x = 0…7. */
const rig = () => Array.from({ length: 8 }, (_, i) => fixture(`f${i}`, i, 0, ['DIMMER', 'RED', 'GREEN', 'BLUE']));

/** Color `steps` effect with one step-0 gradient RED 0 → 255 over `ids`. */
function gradientEffect(ids: string[]): Effect {
  const effect = createEffect('color', 'steps', ids, 'gfx');
  effect.gradients = [{
    stepIndex: 0,
    from: { x: 0, y: 0 },
    to: { x: ids.length - 1, y: 0 },
    stops: [{ pos: 0, values: { RED: 0, GREEN: 0, BLUE: 0 } }, { pos: 1, values: { RED: 255, GREEN: 0, BLUE: 0 } }],
    fixtureIds: [...ids],
  }];
  return effect;
}

/** Plain activation context over arrays. */
export function makeCtx(presets: Preset[], fixtures: Fixture[]) {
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

/** Ordinary preset: RED = `red` on every given fixture. */
function redPreset(id: string, ids: string[], red: number): Preset {
  return {
    id, name: id, createdAt: '',
    categories: [{ type: 'color', label: id, fixtureIds: ids, channels: [{ channelIndex: 1, channelType: 'RED', stepValues: [red] }] }],
  };
}

/** Shared one-step timing. */
const TIMING = { stepsCount: 1, activeEditStep: 0, isPlaying: false, stepDuration: { mode: 'beat' as const, timeMs: 1000, beatValue: 1, beatOffset: 0 }, fadeDuration: { mode: 'beat' as const, timeMs: 0, beatValue: 0, beatOffset: 0 } };

/**
 * Dimmer values layer: DIMMER = `value`. Stored in the old single-category
 * shape on purpose: the resolver normalizes it, so these tests also cover
 * layers saved before layers had parts.
 */
function dimmerLayer(id: string, value: number): Preset {
  const legacy: LegacyLayerContent = { layer: 'steps', category: 'dimmer', values: { steps: [{ DIMMER: value }], chaser: TIMING } };
  return { id, name: id, createdAt: '', categories: [], layer: 'steps', content: legacy as unknown as LayerContent };
}

describe('transitions in one tick', () => {
  it('a layer change right after a preset change (same tick, e.g. tail replay) keeps the new preset', () => {
    const fixtures = rig();
    const ids = fixtures.map(f => String(f.id));
    const presets = [redPreset('X', ids, 10), redPreset('A', ids, 200), dimmerLayer('D', 99)];
    const { ctx, state } = makeCtx(presets, fixtures);
    state.selected = 'X';
    applyActivePreset(ctx, 'X');
    // SetActivePreset A, then SetActiveLayers — synchronously, as tail replay does.
    const replay: ReplayContext & EffectsHost = {
      sceneNodes: [], flatFixtures: fixtures, modifiers: [], savedPresets: presets,
      setSavedPresets: () => {},
      getSelectedPresetId: ctx.getSelectedPresetId,
      setSelectedPresetId: ctx.setSelectedPresetId,
      getActiveLayers: ctx.getActiveLayers,
      setActiveLayers: ctx.setActiveLayers,
      getEffects: ctx.getEffects,
      setEffects: ctx.setEffects,
    } as unknown as ReplayContext & EffectsHost;
    commandFromPayload('SetActivePreset', { presetId: 'A' }, replay)!.execute();
    commandFromPayload('SetActiveLayers', { assignments: [{ presetId: 'D', fixtureIds: ids }] }, replay)!.execute();
    expect(state.selected).toBe('A');
    expect(fixtures.map(f => f.channels[1]!.chaserConfig.stepValues[0])).toEqual(ids.map(() => 200));
    expect(fixtures.map(f => f.channels[0]!.chaserConfig.stepValues[0])).toEqual(ids.map(() => 99));
  });
});

describe('source rows that cannot be resolved', () => {
  it('keep their fixtures as an empty slot (deleted layer, non-layer source, self reference)', () => {
    const fixtures = rig();
    const P: Preset = {
      id: 'P', name: 'P', createdAt: '', categories: [
        { type: 'color', label: '', fixtureIds: ['f0'], channels: [], source: 'gone', layer: 'steps' },
        { type: 'dimmer', label: '', fixtureIds: ['f1'], channels: [], source: 'P', layer: 'steps' },
        { type: 'color', label: '', fixtureIds: ['f2'], channels: [{ channelIndex: 1, channelType: 'RED', stepValues: [9] }] },
      ],
    };
    const resolved = resolveActive(P, [], [P], fixtures)!;
    expect(resolved.categories.map(r => [r.type, r.layer, r.fixtureIds, r.source])).toEqual([
      ['color', 'steps', ['f0'], undefined],
      ['dimmer', 'steps', ['f1'], undefined],
      ['color', undefined, ['f2'], undefined],
    ]);
    // Applying it resets the slot instead of leaving the previous values.
    fixtures[0]!.channels[1]!.chaserConfig.stepValues = [123];
    const { ctx } = makeCtx([P], fixtures);
    applyActivePreset(ctx, 'P');
    expect(fixtures[0]!.channels[1]!.chaserConfig.stepValues).toEqual([0]);
  });
});

describe('DeletePresetCommand of a layer', () => {
  it('undo after another layer change keeps that change and brings the deleted layer back', async () => {
    const { DeletePresetCommand } = await import('../commands/preset-commands');
    const fixtures = rig();
    const L = dimmerLayer('L', 50);
    const N = { ...redValuesLayer('N', 80) };
    const state = { presets: [L, N] as Preset[], layers: [{ presetId: 'L', fixtureIds: ['f0', 'f1'] }] as LayerAssignment[] };
    const host = { getFixtures: () => fixtures, getActiveLayers: () => state.layers, setActiveLayers: (next: LayerAssignment[]) => { state.layers = next; } };
    const cmd = new DeletePresetCommand(L, () => state.presets, (p) => { state.presets = p; }, () => null, () => {}, host);
    cmd.execute();
    expect(state.layers).toEqual([]);
    // A layer activation in between (not undoable).
    state.layers = [{ presetId: 'N', fixtureIds: ['f5'] }];
    cmd.undo();
    expect(state.layers).toEqual([{ presetId: 'N', fixtureIds: ['f5'] }, { presetId: 'L', fixtureIds: ['f0', 'f1'] }]);
  });
});

/** Color values layer: RED = `value`. */
function redValuesLayer(id: string, value: number): Preset {
  const layer = dimmerLayer(id, value);
  const legacy: LegacyLayerContent = { layer: 'steps', category: 'color', values: { steps: [{ RED: value }], chaser: TIMING } };
  return { ...layer, content: legacy as unknown as LayerContent };
}

describe('unsaved changes with step gradients', () => {
  it('a gradient saved into an ordinary preset is no unsaved change', () => {
    const fixtures = rig();
    const ids = fixtures.slice(0, 4).map(f => String(f.id));
    const programmed = gradientEffect(ids);
    applyEffectGradients([programmed], fixtures);
    // "Save Preset": the gradient is stored baked into the channel rows.
    const saved: Preset = { id: 'P', name: 'P', createdAt: '', categories: extractCategories(fixtures, [programmed], null) };
    const composite = resolveActive(saved, [], [saved], fixtures);
    expect(extractCategories(fixtures, [programmed], composite, undefined, { stepGradients: true })).toEqual([]);
  });

  it('a gradient programmed on top of an ordinary preset still shows (with its row)', () => {
    const fixtures = rig();
    const saved: Preset = { id: 'P', name: 'P', createdAt: '', categories: extractCategories(fixtures, [], null) };
    const ids = fixtures.slice(0, 4).map(f => String(f.id));
    const programmed = gradientEffect(ids);
    applyEffectGradients([programmed], fixtures);
    const rows = extractCategories(fixtures, [programmed], resolveActive(saved, [], [saved], fixtures), undefined, { stepGradients: true });
    expect(rows.some(r => r.effect?.gradients?.length)).toBe(true);
  });
});
