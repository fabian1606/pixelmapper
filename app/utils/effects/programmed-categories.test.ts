/**
 * Tests of `programmedCategories`: default-only categories are not
 * programmed; changed values, playing / multi-step chasers and non-empty
 * motion / texture effects are.
 */
import { describe, expect, it } from 'vitest';
import { Fixture } from '~/utils/engine/core/fixture';
import { createEffect, createMotionSegment } from './defaults';
import { programmedCategories } from './programmed-categories';

/** An RGB+dimmer fixture with every channel on its default value. */
function plain(id: string): Fixture {
  const f = Fixture.createRGBFixture(id);
  for (const ch of f.channels) ch.chaserConfig.stepValues = [ch.defaultValue ?? 0];
  return f;
}

describe('programmedCategories', () => {
  it('is empty for fixtures with only default values', () => {
    expect([...programmedCategories([plain('a')], [])]).toEqual([]);
  });

  it('marks a category whose step value is off the default', () => {
    const f = plain('a');
    f.channels[0]!.chaserConfig.stepValues[0] = 200;
    expect(programmedCategories([f], []).has('color')).toBe(true);
  });

  it('marks a category with several steps', () => {
    const f = plain('a');
    for (const ch of f.channels) ch.chaserConfig.stepsCount = 2;
    expect(programmedCategories([f], []).has('color')).toBe(true);
  });

  it('marks the category of a non-empty effect on one of the fixtures, not an empty one', () => {
    const f = plain('a');
    const empty = createEffect('position', 'motion', [f.id], 'e0');
    const motion = createEffect('intensity', 'motion', [f.id], 'e1');
    motion.motion.items.push(createMotionSegment('travel'));
    const elsewhere = createEffect('beam', 'motion', ['other'], 'e2');
    elsewhere.motion.items.push(createMotionSegment('travel'));
    const cats = programmedCategories([f], [empty, motion, elsewhere]);
    expect([...cats]).toEqual(['intensity']);
  });
});
