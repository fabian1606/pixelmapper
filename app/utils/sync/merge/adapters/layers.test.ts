// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { rebaseChange } from '../index';
import { makeState, preset } from './test-state';
import { cloneLayerAssignments, serializeProject } from '~/utils/engine/serialize';
import { COMMAND_LABELS } from '~/utils/sync/version-activity';

/** Rebase of `SetActiveLayers` / `layers.set` (preset-layers plan §7) and the snapshot field. */

describe('SetActiveLayers / layers.set', () => {
  const payload = { assignments: [{ presetId: 'L', fixtureIds: [1] }, { presetId: 'gone', fixtureIds: [2] }] };

  it('drops assignments of deleted layer presets and keeps the rest', () => {
    const current = makeState({ savedPresets: [preset('L')] });
    for (const type of ['SetActiveLayers', 'layers.set']) {
      const res = rebaseChange({ type, payload }, current);
      expect(res.skipped).toBeFalsy();
      expect(res.payload).toEqual({ assignments: [{ presetId: 'L', fixtureIds: [1] }] });
      expect(res.conflicts).toEqual([]);
    }
  });

  it('a remote change of the assignments since `previous` is a conflict (local wins)', () => {
    const presets = [preset('L'), preset('gone')];
    const previous = makeState({ savedPresets: presets, activeLayers: [] });
    const current = makeState({ savedPresets: presets, activeLayers: [{ presetId: 'L', fixtureIds: [3] }] });
    const res = rebaseChange({ type: 'SetActiveLayers', payload }, current, previous);
    expect(res.payload).toEqual(payload);
    expect(res.conflicts).toMatchObject([{ path: ['activeLayers'] }]);
  });
});

describe('snapshot field activeLayers', () => {
  it('is omitted when empty and cloned (validated) otherwise', () => {
    expect('activeLayers' in serializeProject([], [], {}, [])).toBe(false);
    const layers = [{ presetId: 'L', fixtureIds: [1, 'b'] }];
    const snap = serializeProject([], [], {}, [], [], [], null, 120, 0, {}, [], [], undefined, [], layers);
    expect(snap.activeLayers).toEqual(layers);
    expect(snap.activeLayers![0]).not.toBe(layers[0]);
    expect(cloneLayerAssignments([{ presetId: 1 }, { presetId: 'x', fixtureIds: [] }, null, { presetId: 'y', fixtureIds: [2] }])).toEqual([{ presetId: 'y', fixtureIds: [2] }]);
  });
});

describe('SaveLayerPreset / UpdateLayerContent', () => {
  const content = (red: number) => ({ layer: 'steps', parts: [{ category: 'color', values: { steps: [{ RED: red }] } }] });
  const layerState = (red: number) => makeState({ savedPresets: [{ ...preset('L'), layer: 'steps', content: content(red) } as never] });

  it('SaveLayerPreset replays as recorded (additive by id)', () => {
    const payload = { preset: { ...preset('N'), layer: 'steps', content: content(1) } };
    const res = rebaseChange({ type: 'SaveLayerPreset', payload }, makeState());
    expect(res.skipped).toBeFalsy();
    expect(res.payload).toEqual(payload);
  });

  it('UpdateLayerContent is skipped when the layer is gone', () => {
    const res = rebaseChange({ type: 'UpdateLayerContent', payload: { presetId: 'L', before: content(1), after: content(2) } }, makeState());
    expect(res.skipped).toBeTruthy();
  });

  it('UpdateLayerContent rebases `before` and reports a remote edit as a conflict (local wins)', () => {
    const res = rebaseChange({ type: 'UpdateLayerContent', payload: { presetId: 'L', before: content(1), after: content(2) } }, layerState(5));
    expect(res.skipped).toBeFalsy();
    expect(res.payload).toEqual({ presetId: 'L', before: content(5), after: content(2) });
    expect(res.conflicts).toMatchObject([{ entityId: 'L', path: ['L', 'content', 'parts'] }]);
    // No remote edit: no conflict.
    const clean = rebaseChange({ type: 'UpdateLayerContent', payload: { presetId: 'L', before: content(1), after: content(2) } }, layerState(1));
    expect(clean.conflicts).toEqual([]);
  });

  it('has activity labels', () => {
    expect(COMMAND_LABELS.SaveLayerPreset).toBeTruthy();
    expect(COMMAND_LABELS.UpdateLayerContent).toBeTruthy();
  });
});
