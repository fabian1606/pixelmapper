/** Step chip swatches. */
import { describe, expect, it } from 'vitest';
import { Fixture } from '~/utils/engine/core/fixture';
import { stepSwatches } from './step-swatches';

describe('stepSwatches', () => {
  it('mixes RGB per step and pads with the last value', () => {
    const f = Fixture.createRGBFixture('a');
    f.channels[0]!.chaserConfig.stepValues = [255, 0];
    f.channels[1]!.chaserConfig.stepValues = [0, 128];
    f.channels[2]!.chaserConfig.stepValues = [10];
    expect(stepSwatches([f], 'color', 3)).toEqual(['rgb(255, 0, 10)', 'rgb(0, 128, 10)', 'rgb(0, 128, 10)']);
  });

  it('has no swatch for categories without a color', () => {
    expect(stepSwatches([Fixture.createRGBFixture('a')], 'position', 2)).toEqual([null, null]);
  });
});
