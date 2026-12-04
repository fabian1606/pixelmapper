/**
 * Saving a running preset with layers on top (`preset-absorb-layers.ts`):
 * the "differs because of layers" flag, the assignments left after the
 * save, and the one-step command wrapper.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerAssignment } from '~/utils/layers/types';
import type { SerializableCommand } from '~/components/engine/commands/serializable-command';
import { fixture } from '~/utils/layers/test-helpers';
import { valuesLayer } from './preset-stack.fixture';

// The activation module pulls in the stores (import cycle outside a Nuxt app).
vi.mock('./layer-activation', () => ({ setActiveLayers: vi.fn() }));
vi.mock('~/composables/live-ops/color-override-ops', () => ({ forgetColorOverride: () => {} }));
const { assignmentsAfterSave, presetDiffersByLayers, withAssignmentsAfter } = await import('./preset-absorb-layers');

const fixtures = [fixture('a', 0, 0, ['RED']), fixture('b', 1, 0, ['RED'])];
const red = valuesLayer('L', 255);
/** Preset with an inline color row on both fixtures. */
const inline: Preset = {
  id: 'P', name: 'P', createdAt: '',
  categories: [{ type: 'color', label: '', fixtureIds: ['a', 'b'], channels: [{ channelIndex: 0, channelType: 'RED', stepValues: [10] }] }],
};
/** The same preset linking the layer on both fixtures. */
const linkedRows: PresetCategory[] = [{ type: 'color', label: 'L', fixtureIds: ['a', 'b'], channels: [], source: 'L', layer: 'steps' }];
const linked: Preset = { ...inline, categories: linkedRows };

describe('presetDiffersByLayers', () => {
  it('is true while an assignment supplies a slot the preset does not link to that layer', () => {
    const on: LayerAssignment[] = [{ presetId: 'L', fixtureIds: ['a'] }];
    expect(presetDiffersByLayers(inline, on, [inline, red])).toBe(true);
    expect(presetDiffersByLayers(linked, on, [linked, red])).toBe(false);
    expect(presetDiffersByLayers(inline, [], [inline, red])).toBe(false);
    expect(presetDiffersByLayers(null, on, [inline, red])).toBe(false);
  });
});

describe('assignmentsAfterSave', () => {
  it('ends the assignments in slots the saved preset fills, keeps the rest', () => {
    const on: LayerAssignment[] = [{ presetId: 'L', fixtureIds: ['a', 'b'] }];
    expect(assignmentsAfterSave(inline, linkedRows, on, [inline, red], fixtures)).toEqual([]);
    // A preset filling only fixture a leaves b assigned.
    const onlyA: PresetCategory[] = [{ ...linkedRows[0]!, fixtureIds: ['a'] }];
    expect(assignmentsAfterSave(inline, onlyA, on, [inline, red], fixtures)).toEqual([{ presetId: 'L', fixtureIds: ['b'] }]);
    // A new variant (not in the list yet) works the same way.
    const variant: Preset = { id: 'V', name: 'V', createdAt: '', basePresetId: 'P', categories: [] };
    expect(assignmentsAfterSave(variant, linkedRows, on, [inline, red], fixtures)).toEqual([]);
  });
});

describe('withAssignmentsAfter', () => {
  it('switches the assignments with the inner command as one step', () => {
    const calls: string[] = [];
    const inner: SerializableCommand = {
      commandType: 'OverwritePreset', description: 'Overwrite', toPayload: () => ({ x: 1 }),
      execute: () => calls.push('exec'), undo: () => calls.push('undo'),
    };
    const before: LayerAssignment[] = [{ presetId: 'L', fixtureIds: ['a'] }];
    const after: LayerAssignment[] = [];
    const cmd = withAssignmentsAfter(inner, before, after, next => calls.push(`layers:${next.length}`)) as SerializableCommand;
    cmd.execute();
    cmd.undo();
    expect(calls).toEqual(['exec', 'layers:0', 'undo', 'layers:1']);
    expect(cmd.commandType).toBe('OverwritePreset');
    expect(cmd.toPayload()).toEqual({ x: 1 });
  });
});
