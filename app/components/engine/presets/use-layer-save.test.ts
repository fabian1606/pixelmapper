/**
 * Layer saving of the presets panel (save icon of a Layers section): which
 * rows count for which layer, when the icon shows (unsaved rows, or running
 * content that does not come from a layer), what a click saves (the full
 * current state) and that it assigns the new layer. `abstractLayer`,
 * `suggestLayerName`, `extractCategories`, `notify` and
 * `setLayerAssignment` are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Command } from '~/components/engine/composables/use-history';
import type { Preset, PresetCategory, PresetCategoryType } from '~/utils/engine/preset-types';
import type { AbstractLayerResult, LayerContent } from '~/utils/layers/types';
import { createEffect, createMotionSegment, createTexture } from '~/utils/effects/defaults';

// ── Mocks (contract functions of packages A and B) ───────────────────────────

// The preset commands (linking) reach the store only lazily.
vi.mock('~/stores/engine-store', () => ({ useEngineStore: () => { throw new Error('no store in tests'); } }));
const abstractLayer = vi.fn();
vi.mock('~/utils/layers/abstract', () => ({ abstractLayer: (args: unknown) => abstractLayer(args) }));
vi.mock('~/utils/layers/naming', () => ({
  suggestLayerName: (content: LayerContent, taken: readonly string[]) => {
    const base = `${content.layer}-${content.parts[0]!.category}`;
    let name = base;
    for (let i = 2; taken.includes(name); i++) name = `${base} ${i}`;
    return name;
  },
}));
const setLayerAssignment = vi.fn();
vi.mock('~/components/engine/composables/layer-activation', () => ({
  setLayerAssignment: (...args: unknown[]) => setLayerAssignment(...args),
  toggleLayer: vi.fn(),
}));

/** Rows the mocked full-state capture returns (null = the unsaved rows). */
let currentState: PresetCategory[] | null = null;
const extractCategories = vi.fn();
vi.mock('~/components/engine/composables/preset-diff', () => ({
  extractCategories: (...a: unknown[]) => extractCategories(...a),
}));
const notify = vi.fn();
vi.mock('~/composables/use-notifications', () => ({ notify: (n: unknown) => notify(n) }));

const { useLayerSave, groupUnsavedByLayer, runningOwnLayers, VALUES_DIFFER_REASON } = await import('./use-layer-save');

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** Channel (values) row of `type` on `ids`. */
function valuesRow(type: PresetCategoryType, ids: (string | number)[]): PresetCategory {
  return { type, label: type, fixtureIds: ids, channels: [{ channelIndex: 0, channelType: 'RED', stepValues: [255] }] };
}

/** Effect row of `layer` on `ids` (with one item, so not a "removed" marker). */
function effectRow(layer: 'motion' | 'texture', ids: (string | number)[], empty = false): PresetCategory {
  const effect = createEffect('intensity', layer, []);
  if (!empty && layer === 'motion') effect.motion.items = [createMotionSegment('travel')];
  if (!empty && layer === 'texture') effect.texture.items = [createTexture('noise')];
  return { type: 'dimmer', label: 'fx', fixtureIds: ids, channels: [], effect };
}

/** Successful abstraction result for the given args: one part per category in the rows. */
function ok(args: { layer: string; category?: PresetCategoryType; rows: PresetCategory[] }): AbstractLayerResult {
  const categories = [...new Set(args.rows.map(r => r.type))];
  const content = args.layer === 'steps'
    ? { layer: 'steps' as const, parts: categories.map(category => ({ category, values: { steps: [{ RED: 255 }], chaser: {} as never } })) }
    : { layer: args.layer as 'motion', parts: categories.map(category => ({ category, effect: args.rows.find(r => r.type === category)!.effect! })) };
  return { ok: true, content, fixtureIds: [...new Set(args.rows.flatMap(r => r.fixtureIds))], suggestedName: 'x' };
}

/** Builds the composable with recording history. */
function setup(rows: PresetCategory[], opts: { selected?: (string | number)[]; presets?: Preset[]; composite?: Preset | null; rowFromLayer?: (row: PresetCategory) => boolean } = {}) {
  const unsaved = ref<PresetCategory[]>(rows);
  const composite = ref<Preset | null>(opts.composite ?? null);
  extractCategories.mockImplementation(() => currentState ?? unsaved.value);
  const selected = ref(new Set(opts.selected ?? []));
  const savedPresets = ref<Preset[]>(opts.presets ?? []);
  const executed: Command[] = [];
  const history = { execute: (cmd: Command) => { cmd.execute(); executed.push(cmd); } };
  const save = useLayerSave({
    unsavedChanges: unsaved,
    fixtures: () => [],
    selectedFixtureIds: () => selected.value,
    savedPresets,
    history,
    composite: () => composite.value,
    effects: () => [],
    rowFromLayer: opts.rowFromLayer,
  });
  return { save, unsaved, selected, savedPresets, executed, composite };
}

beforeEach(() => {
  abstractLayer.mockReset();
  abstractLayer.mockImplementation(ok);
  setLayerAssignment.mockReset();
  extractCategories.mockReset();
  notify.mockReset();
  currentState = null;
});

/** Preset whose composite holds `rows`. */
function running(rows: PresetCategory[]): Preset {
  return { id: 'look', name: 'Look', createdAt: '', categories: rows };
}

// ── Row grouping ─────────────────────────────────────────────────────────────

describe('groupUnsavedByLayer', () => {
  it('sorts channel rows to values and effect rows to their layer; skips "no effect" markers', () => {
    const by = groupUnsavedByLayer([valuesRow('color', [1]), effectRow('motion', [1]), effectRow('texture', [2], true)], new Set());
    expect(by.steps).toHaveLength(1);
    expect(by.motion).toHaveLength(1);
    expect(by.texture).toHaveLength(0);
  });

  it('restricts rows to the selection (narrowed fixture ids, rows outside dropped)', () => {
    const by = groupUnsavedByLayer([valuesRow('color', [1, 2]), valuesRow('dimmer', [3])], new Set([2]));
    expect(by.steps).toHaveLength(1);
    expect(by.steps[0]!.fixtureIds).toEqual([2]);
  });
});

// ── `+` state ────────────────────────────────────────────────────────────────

describe('useLayerSave: + state', () => {
  it('enables only sections with unsaved rows', () => {
    const { save } = setup([valuesRow('color', [1]), effectRow('motion', [1])]);
    expect(save.unsavedLayers.value).toEqual({ steps: true, motion: true, texture: false });
    expect(save.addState('steps').enabled).toBe(true);
    expect(save.addState('motion').enabled).toBe(true);
    expect(save.addState('texture')).toMatchObject({ enabled: false });
  });

  it('is disabled when the selection holds none of the unsaved rows', () => {
    const { save } = setup([valuesRow('color', [1])], { selected: [9] });
    expect(save.addState('steps').enabled).toBe(false);
  });

  it('disables Values with the reason when values differ between fixtures', () => {
    abstractLayer.mockImplementation(() => ({ ok: false, reason: 'values-differ' }));
    const { save } = setup([valuesRow('color', [1, 2])]);
    expect(save.addState('steps')).toEqual({ enabled: false, reason: VALUES_DIFFER_REASON });
  });

  it('does not abstract motion / texture to compute the state', () => {
    const { save } = setup([effectRow('motion', [1])]);
    save.addState('motion');
    expect(abstractLayer).not.toHaveBeenCalled();
  });

  it('shows the kinds a running preset has, with nothing unsaved', () => {
    const { save } = setup([], { composite: running([valuesRow('color', [1]), effectRow('motion', [1])]) });
    expect(save.addState('steps').enabled).toBe(true);
    expect(save.addState('motion').enabled).toBe(true);
    expect(save.addState('texture').enabled).toBe(false);
    expect(abstractLayer).not.toHaveBeenCalled();
  });

  it('hides a kind that runs unchanged from an active layer', () => {
    const fromLayer: PresetCategory = { ...effectRow('motion', [1]), layer: 'motion' };
    const { save } = setup([], { composite: running([fromLayer]) });
    expect(save.addState('motion').enabled).toBe(false);
  });

  it('shows a kind whose row was unlinked from its layer (it still carries `layer`)', () => {
    // "Unlink" leaves an inline copy that keeps `layer`; no layer supplies it any more.
    const unlinked: PresetCategory = { ...effectRow('motion', [1]), layer: 'motion' };
    const { save } = setup([], { composite: running([unlinked]), rowFromLayer: () => false });
    expect(save.addState('motion').enabled).toBe(true);
  });

  it('shows a kind a layer supplies on some fixtures and the preset on others', () => {
    const fromLayer: PresetCategory = { ...effectRow('motion', [1]), layer: 'motion' };
    const { save } = setup([], { composite: running([fromLayer, effectRow('motion', [2])]) });
    expect(save.addState('motion').enabled).toBe(true);
  });

  it('counts gradient-only values effects as values; skips "no effect" markers', () => {
    const gradient = effectRow('motion', [1], true);
    const steps = createEffect('color', 'steps', []);
    steps.gradients = [{ stepIndex: 0, from: { x: 0, y: 0 }, to: { x: 1, y: 0 }, stops: [], fixtureIds: [1] }];
    expect(runningOwnLayers(running([gradient, { type: 'color', label: 'g', fixtureIds: [1], channels: [], effect: steps }])))
      .toEqual({ steps: true, motion: false, texture: false });
  });

  it('follows the unsaved rows reactively', () => {
    const { save, unsaved } = setup([]);
    expect(save.addState('steps').enabled).toBe(false);
    unsaved.value = [valuesRow('color', [1])];
    expect(save.addState('steps').enabled).toBe(true);
  });
});

// ── What `+` saves ───────────────────────────────────────────────────────────

describe('useLayerSave: saveLayer', () => {
  it('saves ONE layer over every running category of the kind and assigns it', () => {
    const { save, savedPresets, executed } = setup([valuesRow('color', [1, 2]), valuesRow('dimmer', [3]), effectRow('motion', [1])]);
    const created = save.saveLayer('steps');

    expect(created).toHaveLength(1);
    const [layer] = created;
    expect((layer!.content as { parts: { category: string }[] }).parts.map(p => p.category)).toEqual(['color', 'dimmer']);
    expect(executed).toHaveLength(1);
    expect(savedPresets.value).toHaveLength(1);
    expect(layer).toMatchObject({ layer: 'steps', categories: [] });
    expect(layer!.id).toMatch(/^preset/);
    expect(layer!.basePresetId).toBeUndefined();
    // One abstraction over both categories (no `category` passed).
    expect(abstractLayer).toHaveBeenCalledTimes(1);
    expect(abstractLayer.mock.calls[0]![0]).toMatchObject({ layer: 'steps' });
    expect(abstractLayer.mock.calls[0]![0].category).toBeUndefined();
    expect(setLayerAssignment).toHaveBeenCalledWith(layer!.id, [1, 2, 3]);
  });

  it('passes the category when only one runs', () => {
    const { save } = setup([valuesRow('color', [1])]);
    save.saveLayer('steps');
    expect(abstractLayer.mock.calls[0]![0]).toMatchObject({ layer: 'steps', category: 'color' });
  });

  it('names from the content and avoids taken names', () => {
    const existing: Preset = { id: 'l1', name: 'motion-dimmer', createdAt: '', categories: [], layer: 'motion' };
    const { save } = setup([effectRow('motion', [1])], { presets: [existing] });
    const [created] = save.saveLayer('motion');
    expect(created!.name).toBe('motion-dimmer 2');
  });

  it('saves only the selected fixtures when there is a selection', () => {
    const { save } = setup([valuesRow('color', [1, 2])], { selected: [2] });
    const [created] = save.saveLayer('steps');
    expect(abstractLayer.mock.calls[0]![0].rows[0].fixtureIds).toEqual([2]);
    expect(setLayerAssignment).toHaveBeenCalledWith(created!.id, [2]);
  });

  it('refuses to save values that differ between fixtures and says why', () => {
    abstractLayer.mockImplementation(() => ({ ok: false, reason: 'values-differ' }));
    const { save, savedPresets } = setup([valuesRow('color', [1, 2])]);
    expect(save.saveLayer('steps')).toEqual([]);
    expect(savedPresets.value).toEqual([]);
    expect(setLayerAssignment).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      variant: 'warning',
      title: 'Could not save the layer',
      description: `Color: ${VALUES_DIFFER_REASON}`,
    }));
  });

  it('saves the full current state (not only the diff) and assigns it', () => {
    const { save } = setup([], { composite: running([effectRow('motion', [1, 2])]) });
    currentState = [effectRow('motion', [1, 2]), valuesRow('color', [1])];
    const [created] = save.saveLayer('motion');
    expect(extractCategories.mock.calls[0]![2]).toBeNull();
    expect(extractCategories.mock.calls[0]![4]).toEqual({ stepGradients: true });
    expect(created!.layer).toBe('motion');
    expect(setLayerAssignment).toHaveBeenCalledWith(created!.id, [1, 2]);
  });

  it('undo removes the layer and drops its assignment', () => {
    const { save, savedPresets, executed } = setup([effectRow('motion', [1])]);
    const [created] = save.saveLayer('motion');
    executed[0]!.undo();
    expect(savedPresets.value).toEqual([]);
    expect(setLayerAssignment).toHaveBeenLastCalledWith(created!.id, null);
  });
});
