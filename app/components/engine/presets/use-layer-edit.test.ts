/**
 * Layer editing on the Layers side: when overwrite / "Create Variant" show
 * (assigned + unsaved changes in the slot on its fixtures), what they do,
 * how a refusal is reported, and which layer the shortcut overwrites.
 * Activation, the live effect, the store-reading overwrite and the slot
 * abstraction are mocked; the unsaved-slot index is the real one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerAssignment, LayerContent } from '~/utils/layers/types';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';

vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => { throw new Error('no store in tests'); } }));
const setLayerAssignment = vi.fn();
vi.mock('~/components/engine/composables/layer-activation', () => ({
  setLayerAssignment: (...a: unknown[]) => setLayerAssignment(...a),
  toggleLayer: vi.fn(),
}));
const activeLayerLiveEffect = vi.fn();
vi.mock('~/components/engine/composables/layer-live-effect', () => ({
  activeLayerLiveEffect: (id: string) => activeLayerLiveEffect(id),
}));
const overwriteActiveLayer = vi.fn();
const abstractSlotState = vi.fn();
vi.mock('~/components/engine/composables/layer-overwrite', async (orig) => ({
  ...(await orig<object>()),
  overwriteActiveLayer: (...a: unknown[]) => overwriteActiveLayer(...a),
  abstractSlotState: (...a: unknown[]) => abstractSlotState(...a),
}));
const notify = vi.fn();
vi.mock('~/composables/use-notifications', () => ({ notify: (n: unknown) => notify(n) }));
vi.mock('~/components/engine/composables/layer-slot-state', () => ({ suppliedLayerIds: () => new Set() }));

const { useLayerEdit } = await import('./use-layer-edit');

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** Motion content with one segment of the given duration end. */
function motion(end = 1): LayerContent {
  const effect = createEffect('intensity', 'motion', []);
  effect.motion.items = [createMotionSegment('travel', { id: 'seg', end })];
  return { layer: 'motion', parts: [{ category: 'dimmer', effect }] };
}

const sweep: Preset = { id: 'sweep', name: 'Sweep', createdAt: '', categories: [], layer: 'motion', content: motion() };
const fast: Preset = { id: 'fast', name: 'Fast', createdAt: '', categories: [], layer: 'motion', basePresetId: 'sweep', contentPatch: {} };
/** Unsaved motion row on fixture 1. */
const motionRow: PresetCategory = { type: 'dimmer', label: 'fx', fixtureIds: [1], channels: [], effect: createEffect('intensity', 'motion', []) };

/** Edit state over sweep + its variant. */
function setup(active: LayerAssignment[], unsaved: PresetCategory[]) {
  const savedPresets = ref<Preset[]>([sweep, fast]);
  const executed: Command[] = [];
  const startRename = vi.fn();
  const edit = useLayerEdit({
    savedPresets,
    activeLayers: ref(active),
    unsavedChanges: ref(unsaved),
    allFixtures: () => [],
    effects: () => [],
    history: { execute: (c: Command) => { c.execute(); executed.push(c); } },
    rename: { startRename } as never,
  });
  return { edit, savedPresets, executed, startRename };
}

beforeEach(() => {
  setLayerAssignment.mockReset();
  activeLayerLiveEffect.mockReset().mockReturnValue({ presetId: 'sweep', slot: { layer: 'motion', category: 'dimmer' }, category: 'intensity', fixtureIds: [1, 2], effectId: 'fx' });
  overwriteActiveLayer.mockReset().mockReturnValue({ ok: true });
  abstractSlotState.mockReset().mockReturnValue({ ok: true, content: motion(0.5), fixtureIds: [1, 2], suggestedName: 'x' });
  notify.mockReset();
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe('useLayerEdit affordances', () => {
  it('shows overwrite only while assigned with unsaved changes in its slot on its fixtures', () => {
    expect(setup([], [motionRow]).edit.canOverwrite(sweep)).toBe(false);
    expect(setup([{ presetId: 'sweep', fixtureIds: [1, 2] }], []).edit.canOverwrite(sweep)).toBe(false);
    expect(setup([{ presetId: 'sweep', fixtureIds: [3] }], [motionRow]).edit.canOverwrite(sweep)).toBe(false);
    const colorRow: PresetCategory = { type: 'color', label: 'c', fixtureIds: [1], channels: [] };
    expect(setup([{ presetId: 'sweep', fixtureIds: [1, 2] }], [colorRow]).edit.canOverwrite(sweep)).toBe(false);
    expect(setup([{ presetId: 'sweep', fixtureIds: [1, 2] }], [motionRow]).edit.canOverwrite(sweep)).toBe(true);
  });

  it('offers "Create Variant" on the base while the base or a variant is active with changes', () => {
    expect(setup([{ presetId: 'fast', fixtureIds: [1] }], [motionRow]).edit.canCreateVariant(sweep)).toBe(true);
    expect(setup([{ presetId: 'fast', fixtureIds: [1] }], []).edit.canCreateVariant(sweep)).toBe(false);
  });
});

describe('useLayerEdit actions', () => {
  it('overwrites through the shared overwrite and reports values-differ', () => {
    const { edit } = setup([{ presetId: 'sweep', fixtureIds: [1] }], [motionRow]);
    expect(edit.overwrite(sweep)).toBe(true);
    expect(overwriteActiveLayer).toHaveBeenCalledWith('sweep', expect.anything());
    overwriteActiveLayer.mockReturnValue({ ok: false, reason: 'values-differ' });
    expect(edit.overwrite(sweep)).toBe(false);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ variant: 'warning', title: 'Could not overwrite the layer' }));
  });

  it('names the category whose values differ', () => {
    overwriteActiveLayer.mockReturnValue({ ok: false, reason: 'values-differ', category: 'color' });
    const { edit } = setup([{ presetId: 'sweep', fixtureIds: [1] }], [motionRow]);
    edit.overwrite(sweep);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringMatching(/^Color: /) }));
  });

  it('creates a patch variant of the root, assigns it to the active fixtures and renames it', async () => {
    const { edit, savedPresets, startRename } = setup([{ presetId: 'sweep', fixtureIds: [1, 2] }], [motionRow]);
    const variant = edit.createVariant(sweep)!;
    expect(variant).toMatchObject({ layer: 'motion', basePresetId: 'sweep', name: 'Variant 2' });
    expect(variant.content).toBeUndefined();
    expect(variant.contentPatch).toBeDefined();
    expect(savedPresets.value.map(p => p.id)).toContain(variant.id);
    expect(setLayerAssignment).toHaveBeenCalledWith(variant.id, [1, 2]);
    // The active member's categories are re-abstracted on its fixtures.
    expect(abstractSlotState.mock.calls[0]!.slice(0, 3)).toEqual(['motion', ['dimmer'], [1, 2]]);
    await nextTick();
    expect(startRename).toHaveBeenCalledWith(variant);
  });

  it('reports a refused variant and saves nothing', () => {
    abstractSlotState.mockReturnValue({ ok: false, reason: 'values-differ' });
    const { edit, savedPresets } = setup([{ presetId: 'sweep', fixtureIds: [1] }], [motionRow]);
    expect(edit.createVariant(sweep)).toBeNull();
    expect(savedPresets.value).toHaveLength(2);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not create the variant' }));
  });

  it('shortcut: overwrites the open family member, else the only candidate, else nothing', () => {
    const { edit } = setup([{ presetId: 'fast', fixtureIds: [1] }], [motionRow]);
    expect(edit.overwriteCurrent('sweep')).toBe(true);
    expect(overwriteActiveLayer).toHaveBeenLastCalledWith('fast', expect.anything());
    expect(edit.overwriteCurrent(undefined)).toBe(true);
    expect(setup([], [motionRow]).edit.overwriteCurrent('sweep')).toBe(false);
  });
});
