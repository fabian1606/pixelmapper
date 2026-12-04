/**
 * Link candidates of a full capture: the active preset's `source` rows (base
 * first), then the active assignments, which take their fixtures out of a
 * preset link of the same slot. Regression: overwriting a preset that links
 * a layer used to inline the layer (link and usage count lost).
 */
import { describe, expect, it } from 'vitest';
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import type { LayerContent } from '~/utils/layers/types';
import { createEffect } from '~/utils/effects/defaults';
import { linkCandidates } from './link-candidates';

/** Motion layer on the dimmer category. */
function motionLayer(id: string): Preset {
  const content: LayerContent = { layer: 'motion', parts: [{ category: 'dimmer', effect: createEffect('intensity', 'motion', []) }] };
  return { id, name: id, createdAt: '', categories: [], layer: 'motion', content };
}

/** Values layer on the color category. */
const red: Preset = {
  id: 'red', name: 'Red', createdAt: '', categories: [], layer: 'steps',
  content: { layer: 'steps', parts: [{ category: 'color', values: { steps: [{ RED: 255 }], chaser: {} as never } }] },
};

/** `source` row of `layerId` on `ids`. */
const link = (layerId: string, layer: 'motion' | 'steps', type: 'dimmer' | 'color', ids: number[]): PresetCategory =>
  ({ type, label: layerId, fixtureIds: ids, channels: [], source: layerId, layer });

const sweep = motionLayer('sweep');
const circle = motionLayer('circle');
const look: Preset = {
  id: 'look', name: 'Look', createdAt: '',
  categories: [link('sweep', 'motion', 'dimmer', [1, 2, 3]), link('red', 'steps', 'color', [1, 2, 3])],
};
const all = [sweep, circle, red, look];

describe('linkCandidates', () => {
  it('is the assignments alone without an active preset', () => {
    const a = [{ presetId: 'sweep', fixtureIds: [1] }];
    expect(linkCandidates(null, a, all)).toEqual(a);
  });

  it('offers the links of the active preset (overwrite keeps them)', () => {
    expect(linkCandidates(look, [], all)).toEqual([
      { presetId: 'sweep', fixtureIds: [1, 2, 3] },
      { presetId: 'red', fixtureIds: [1, 2, 3] },
    ]);
  });

  it('lets an assignment take its fixtures out of a link of the same slot only', () => {
    const out = linkCandidates(look, [{ presetId: 'circle', fixtureIds: [3] }], all);
    expect(out).toEqual([
      { presetId: 'sweep', fixtureIds: [1, 2] },
      { presetId: 'red', fixtureIds: [1, 2, 3] },
      { presetId: 'circle', fixtureIds: [3] },
    ]);
  });

  it('never merges an assignment into a link of the same layer (own frame each)', () => {
    const out = linkCandidates(look, [{ presetId: 'sweep', fixtureIds: [4, 5] }], all);
    expect(out.filter(a => a.presetId === 'sweep')).toEqual([
      { presetId: 'sweep', fixtureIds: [1, 2, 3] },
      { presetId: 'sweep', fixtureIds: [4, 5] },
    ]);
  });

  it('reads the base of a variant first; the variant link wins', () => {
    const variant: Preset = { id: 'v', name: 'v', createdAt: '', basePresetId: 'look', categories: [link('circle', 'motion', 'dimmer', [2])] };
    const out = linkCandidates(variant, [], [...all, variant]);
    expect(out).toEqual([
      { presetId: 'sweep', fixtureIds: [1, 3] },
      { presetId: 'red', fixtureIds: [1, 2, 3] },
      { presetId: 'circle', fixtureIds: [2] },
    ]);
  });

  it('skips links to deleted layers', () => {
    const p: Preset = { id: 'p', name: 'p', createdAt: '', categories: [link('gone', 'motion', 'dimmer', [1])] };
    expect(linkCandidates(p, [], [p])).toEqual([]);
  });
});
