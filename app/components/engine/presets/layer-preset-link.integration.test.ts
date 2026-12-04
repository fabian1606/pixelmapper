/**
 * Saving a layer from what the active preset runs links the preset to it
 * (real `abstractLayer`, `setSlotSource`, `resolveActive`,
 * `OverwritePresetCommand`, `extractCategories`; only the stores, the
 * activation and the slot refresh are mocked):
 * the preset gets a `source` row for the slot, the composite stays the same
 * (no unsaved changes), no assignment is made, and undo restores the
 * preset's inline rows and removes the layer.
 */
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Effect } from '~/utils/effects/types';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import { fixture } from '~/utils/layers/test-helpers';

vi.mock('~/composables/live-ops/color-override-ops', () => ({ forgetColorOverride: () => {} }));
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => { throw new Error('no store in tests'); } }));
vi.mock('~/stores/live-bus-store', () => ({ useLiveBusStore: () => { throw new Error('no store in tests'); } }));
vi.mock('~/components/engine/composables/use-history', () => ({ persistChange: () => {} }));
const setLayerAssignment = vi.fn();
vi.mock('~/components/engine/composables/layer-activation', () => ({
  setLayerAssignment: (...a: unknown[]) => setLayerAssignment(...a),
  toggleLayer: vi.fn(),
}));
// The refresh re-applies through the engine store; here it only records its scope.
const scopes: unknown[] = [];
vi.mock('./active-slot-refresh', () => ({
  withActiveSlotRefresh: (inner: Command, scope: unknown) => { scopes.push(scope); return inner; },
}));
vi.mock('~/composables/use-notifications', () => ({ notify: vi.fn() }));

const { extractCategories } = await import('~/components/engine/composables/preset-diff');
const { NO_LAYERS, resolveActive } = await import('~/components/engine/composables/preset-stack');
const { useLayerSave } = await import('./use-layer-save');

const GRADIENTS = { stepGradients: true } as const;

/** Four dimmer fixtures in a row with a travel motion on them (the live effect list). */
function scene() {
  const fixtures = Array.from({ length: 4 }, (_, i) => fixture(`f${i}`, i, 0, ['DIMMER']));
  const ids = fixtures.map(f => f.id);
  const effect = createEffect('intensity', 'motion', ids, 'fx-live');
  effect.motion.items = [createMotionSegment('travel', { id: 'seg', origin: { x: 0, y: 0 }, target: { x: 3, y: 0 } })];
  const effects: Effect[] = [effect];
  // The preset captures what runs (as "Create Preset" does).
  const look: Preset = { id: 'look', name: 'Look', createdAt: '', categories: extractCategories(fixtures, effects, null) };
  return { fixtures, effects, look };
}

describe('saving a layer from the running preset', () => {
  it('links the preset to the new layer instead of assigning it; undo restores the preset', () => {
    const { fixtures, effects, look } = scene();
    const savedPresets = ref<Preset[]>([look]);
    const composite = () => resolveActive(savedPresets.value.find(p => p.id === 'look')!, NO_LAYERS, savedPresets.value, fixtures);
    const unsavedOf = (live: readonly Effect[] = effects): PresetCategory[] => extractCategories(fixtures, live, composite(), undefined, GRADIENTS);
    expect(unsavedOf()).toEqual([]);

    const executed: Command[] = [];
    const save = useLayerSave({
      unsavedChanges: ref(unsavedOf()),
      fixtures: () => fixtures,
      selectedFixtureIds: () => new Set(),
      savedPresets,
      history: { execute: (c: Command) => { c.execute(); executed.push(c); } },
      composite,
      effects: () => effects,
      selectedPresetId: () => 'look',
    });
    expect(save.addState('motion').enabled).toBe(true);

    const [layer] = save.saveLayer('motion');
    expect(layer).toBeDefined();
    expect(executed).toHaveLength(1);
    expect(setLayerAssignment).not.toHaveBeenCalled();
    expect(scopes).toEqual([{ slot: [{ layer: 'motion', category: 'dimmer' }] }]);

    // The preset references the layer for the slot.
    const linked = savedPresets.value.find(p => p.id === 'look')!;
    const source = linked.categories.find(r => r.source === layer!.id);
    expect(source).toMatchObject({ type: 'dimmer', layer: 'motion', channels: [] });
    expect(source!.fixtureIds.map(String).sort()).toEqual(['f0', 'f1', 'f2', 'f3']);
    expect(linked.categories.some(r => r.effect && !r.source)).toBe(false);
    // The composite runs the same motion: the materialized row matches the
    // live effect apart from its (derived) ids, and once the slot refresh
    // has re-applied it (mocked here: done by hand) nothing is unsaved.
    const row = composite()!.categories.find(r => r.effect?.layer === 'motion')!;
    const strip = (e: Effect) => e.motion.items.map(({ id: _id, ...rest }) => rest);
    expect(strip(row.effect!)).toEqual(strip(effects[0]!));
    expect(row.fixtureIds.map(String).sort()).toEqual(['f0', 'f1', 'f2', 'f3']);
    const reapplied: Effect[] = [{ ...row.effect!, fixtureIds: [...row.fixtureIds] }];
    expect(unsavedOf(reapplied)).toEqual([]);

    // Undo: inline rows back, layer gone.
    executed[0]!.undo();
    expect(savedPresets.value.map(p => p.id)).toEqual(['look']);
    expect(savedPresets.value[0]!.categories).toEqual(look.categories);
  });

  it('assigns as before while the slot has unsaved changes', () => {
    const { fixtures, effects, look } = scene();
    const savedPresets = ref<Preset[]>([look]);
    // The motion was edited since the preset was saved.
    const edited = effects.map(e => ({ ...e, motion: { ...e.motion, items: [createMotionSegment('expand', { id: 'seg' })] } }));
    const composite = () => resolveActive(savedPresets.value[0]!, NO_LAYERS, savedPresets.value, fixtures);
    setLayerAssignment.mockReset();
    const save = useLayerSave({
      unsavedChanges: ref(extractCategories(fixtures, edited, composite(), undefined, GRADIENTS)),
      fixtures: () => fixtures,
      selectedFixtureIds: () => new Set(),
      savedPresets,
      history: { execute: (c: Command) => c.execute() },
      composite,
      effects: () => edited,
      selectedPresetId: () => 'look',
    });
    const [layer] = save.saveLayer('motion');
    expect(setLayerAssignment).toHaveBeenCalledWith(layer!.id, expect.any(Array));
    expect(savedPresets.value.find(p => p.id === 'look')!.categories.some(r => r.source)).toBe(false);
  });
});
