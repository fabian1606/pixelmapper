/**
 * Layer commands (plan §11): `UpdateLayerContentCommand` (undo, replay, new
 * presets array) and replay registration of every layer command, including
 * package F's `SaveLayerPreset`, through the always-loaded preset commands.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Preset } from '~/utils/engine/preset-types';
import type { LayerContent } from '~/utils/layers/types';
import type { ReplayContext } from './serializable-command';

// Command modules pull in the stores (import cycle outside a Nuxt app).
vi.mock('../composables/preset-transition', () => ({ applyActiveState: () => {}, settlePresetSelection: () => {} }));
vi.mock('../composables/preset-activation', () => ({ applyActivePreset: () => {} }));
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => { throw new Error('no store in tests'); } }));

// The module the engine store loads for replay registration.
await import('./preset-commands');
const { commandFromPayload } = await import('./serializable-command');
const { UpdateLayerContentCommand } = await import('./layer-commands');
const { DeletePresetCommand } = await import('./preset-commands');
const { buildLayerVariant } = await import('~/utils/layers/variants');
const { layerContentOf, resolvedPresetMap } = await import('~/utils/layers/resolve');

/** Values content with one RED value. */
const content = (red: number): LayerContent => ({
  layer: 'steps',
  parts: [{
    category: 'color',
    values: { steps: [{ RED: red }], chaser: { stepsCount: 1, activeEditStep: 0, isPlaying: false, stepDuration: { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0 }, fadeDuration: { mode: 'beat', timeMs: 0, beatValue: 0, beatOffset: 0 } } },
  }],
});
const layer = (red: number): Preset => ({ id: 'L', name: 'Red', createdAt: '', categories: [], layer: 'steps', content: content(red) });
const other: Preset = { id: 'p', name: 'p', createdAt: '', categories: [] };

/** Minimal replay context over a presets variable. */
function replayCtx(state: { presets: Preset[] }): ReplayContext {
  return {
    sceneNodes: [], flatFixtures: [], modifiers: [],
    get savedPresets() { return state.presets; },
    setSavedPresets: (p) => { state.presets = p; },
    getSelectedPresetId: () => null,
    setSelectedPresetId: () => {},
  };
}

describe('UpdateLayerContentCommand', () => {
  it('replaces array and preset on execute and undo', () => {
    const state = { presets: [other, layer(10)] };
    const before = state.presets;
    const cmd = new UpdateLayerContentCommand('L', content(10), content(50), () => state.presets, (p) => { state.presets = p; });
    cmd.execute();
    expect(state.presets).not.toBe(before);
    expect(state.presets[0]).toBe(other);
    expect(state.presets[1]).not.toBe(before[1]);
    expect(state.presets[1]!.content).toEqual(content(50));
    cmd.undo();
    expect(state.presets[1]!.content).toEqual(content(10));
    expect(cmd.description).toBe('Update Layer "Red"');
  });

  it('ignores unknown and non-layer presets', () => {
    const state = { presets: [other] };
    const before = state.presets;
    new UpdateLayerContentCommand('p', content(1), content(2), () => state.presets, (p) => { state.presets = p; }).execute();
    expect(state.presets).toBe(before);
  });

  it('does not alias the contents it was given', () => {
    const after = content(50);
    const state = { presets: [layer(10)] };
    new UpdateLayerContentCommand('L', content(10), after, () => state.presets, (p) => { state.presets = p; }).execute();
    (after as Extract<LayerContent, { layer: 'steps' }>).parts[0]!.values.steps[0]!.RED = 99;
    expect(state.presets[0]!.content).toEqual(content(50));
  });

  it('replays from its payload', () => {
    const state = { presets: [layer(10)] };
    const payload = new UpdateLayerContentCommand('L', content(10), content(70), () => state.presets, () => {}).toPayload();
    commandFromPayload('UpdateLayerContent', JSON.parse(JSON.stringify(payload)), replayCtx(state))!.execute();
    expect(state.presets[0]!.content).toEqual(content(70));
  });
});

describe('replay registration', () => {
  it('every layer command is registered once the preset commands are loaded', () => {
    const state = { presets: [] as Preset[] };
    for (const type of ['SetActiveLayers', 'UpdateLayerContent', 'SaveLayerPreset']) {
      const payload = type === 'SaveLayerPreset' ? { preset: layer(1) } : type === 'SetActiveLayers' ? { assignments: [] } : { presetId: 'L', before: content(1), after: content(2) };
      expect(commandFromPayload(type, payload, replayCtx(state)), type).not.toBeNull();
    }
  });
});

// ── Layer variants ───────────────────────────────────────────────────────────

/** Base layer `L` and its variant `V` (RED 10 → 30). */
function withVariant(): Preset[] {
  const b = layer(10);
  const v = buildLayerVariant({ base: b, content: content(30), allPresets: [b], id: 'V', name: 'Variant 1', createdAt: '' })!;
  return [b, v];
}

describe('UpdateLayerContentCommand · variants', () => {
  it('updates a variant\'s patch; undo / redo / replay restore it', () => {
    const state = { presets: withVariant() };
    const cmd = new UpdateLayerContentCommand('V', content(30), content(60), () => state.presets, (p) => { state.presets = p; });
    cmd.execute();
    expect(state.presets[1]!.content).toBeUndefined();
    expect(layerContentOf(state.presets[1]!, state.presets)).toEqual(content(60));
    cmd.undo();
    expect(layerContentOf(state.presets[1]!, state.presets)).toEqual(content(30));
    cmd.execute();
    expect(layerContentOf(state.presets[1]!, state.presets)).toEqual(content(60));
    // Replay from the persisted payload on a fresh list.
    const replayed = { presets: withVariant() };
    commandFromPayload('UpdateLayerContent', JSON.parse(JSON.stringify(cmd.toPayload())), replayCtx(replayed))!.execute();
    expect(layerContentOf(replayed.presets[1]!, replayed.presets)).toEqual(content(60));
  });

  it('updating the base leaves the variant\'s patch untouched; the variant follows', () => {
    // A variant that changes the step length, not the value.
    const b = layer(10);
    const fast = content(10);
    if (fast.layer !== 'steps') throw new Error('unreachable');
    fast.parts[0]!.values.chaser.stepDuration.beatValue = 0.5;
    const v = buildLayerVariant({ base: b, content: fast, allPresets: [b], id: 'V', name: 'Fast', createdAt: '' })!;
    const state = { presets: [b, v] };
    new UpdateLayerContentCommand('L', content(10), content(99), () => state.presets, (p) => { state.presets = p; }).execute();
    expect(state.presets[1]).toBe(v);
    const resolved = resolvedPresetMap(state.presets).get('V')!.content!;
    if (resolved.layer !== 'steps') throw new Error('unreachable');
    expect(resolved.parts[0]!.values.steps).toEqual([{ RED: 99 }]);
    expect(resolved.parts[0]!.values.chaser.stepDuration.beatValue).toBe(0.5);
  });
});

describe('DeletePresetCommand · layer base with variants', () => {
  /** Host over arrays (no store). */
  function host(state: { layers: { presetId: string; fixtureIds: (string | number)[] }[] }) {
    return {
      getFixtures: () => [],
      getActiveLayers: () => state.layers,
      setActiveLayers: (next: typeof state.layers) => { state.layers = next; },
    };
  }

  it('leaves the variants (orphaned, as preset variants), ends their assignments, undo restores all', () => {
    const state = { presets: withVariant(), layers: [{ presetId: 'V', fixtureIds: [1] }, { presetId: 'L', fixtureIds: [2] }] };
    const cmd = new DeletePresetCommand(state.presets[0]!, () => state.presets, (p) => { state.presets = p; }, () => null, () => {}, host(state));
    cmd.execute();
    expect(state.presets.map(p => p.id)).toEqual(['V']);
    // The orphan resolves to nothing; its assignment ended with the base's.
    expect(layerContentOf(state.presets[0]!, state.presets)).toBeUndefined();
    expect(state.layers).toEqual([]);
    cmd.undo();
    expect(state.presets.map(p => p.id)).toEqual(['L', 'V']);
    expect(layerContentOf(state.presets[1]!, state.presets)).toEqual(content(30));
    expect(state.layers).toEqual([{ presetId: 'V', fixtureIds: [1] }, { presetId: 'L', fixtureIds: [2] }]);
  });
});

