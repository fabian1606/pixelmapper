// @vitest-environment node
/**
 * Bound faces of effects / modifiers / preset rows, overlay face gating and
 * the projected camera fit points (view faces plan, Phases 2, 5, F3).
 */
import { describe, expect, it } from 'vitest';
import { createEffect } from '~/utils/effects/defaults';
import type { ModifierInstance } from '~/utils/engine/types';
import type { Preset } from '~/utils/engine/preset-types';
import { Fixture } from '~/utils/engine/core/fixture';
import { WORLD_HEIGHT, WORLD_WIDTH } from '~/utils/engine/constants';
import { needsViewSwitch } from './needs-view-switch';
import { boundFace, collectBoundViews, isShownInFace } from './bound-views';
import { faceCenter, faceFitPoints } from './face-fit-points';

/** A color effect bound to a face (undefined = legacy, top). */
function effect(view?: 'front' | 'top') {
  const e = createEffect('color', 'motion', ['a']);
  if (view) e.view = view;
  return e;
}

describe('collectBoundViews', () => {
  it('yields effects, modifier instances and preset effect rows', () => {
    const mod = { id: 'm', view: 'left' } as unknown as ModifierInstance;
    const preset = {
      id: 'p', name: 'P', createdAt: '', categories: [
        { type: 'color', label: 'x', fixtureIds: [], channels: [], effect: effect('front') },
        { type: 'color', label: 'y', fixtureIds: [], channels: [] },
      ],
    } as unknown as Preset;
    expect([...collectBoundViews([effect()], [mod], [preset])]).toEqual([undefined, 'left', 'front']);
  });

  it('turns the switch on for a non-top effect even with flat fixtures', () => {
    const flat = [Fixture.createRGBFixture('a')];
    expect(needsViewSwitch(flat, collectBoundViews([effect('top'), effect()]))).toBe(false);
    expect(needsViewSwitch(flat, collectBoundViews([effect('front')]))).toBe(true);
  });
});

describe('isShownInFace', () => {
  it('shows overlays only in the bound face (missing = top); nothing focused always shows', () => {
    expect(boundFace(effect())).toBe('top');
    expect(isShownInFace(effect(), 'top')).toBe(true);
    expect(isShownInFace(effect(), 'front')).toBe(false);
    expect(isShownInFace(effect('front'), 'front')).toBe(true);
    expect(isShownInFace(null, 'left')).toBe(true);
  });
});

describe('faceFitPoints', () => {
  it('frames heads by their projected position (height runs to negative v)', () => {
    const f = Fixture.createRGBFixture('a');
    f.fixturePosition = { x: 0.5, y: 0.25 };
    f.positionZ = 0.1;
    const top = faceFitPoints([f], 'top', WORLD_WIDTH, WORLD_HEIGHT);
    expect(top[0]).toEqual({ wx: 0.5 * WORLD_WIDTH, wy: 0.25 * WORLD_HEIGHT });
    const front = faceFitPoints([f], 'front', WORLD_WIDTH, WORLD_HEIGHT);
    expect(front[0]!.wx).toBeCloseTo(0.5 * WORLD_WIDTH);
    expect(front[0]!.wy).toBeCloseTo(-0.1 * WORLD_HEIGHT);
    // Origin + one point per head.
    expect(front).toHaveLength(1 + f.beams.length);
  });

  it('centers on the projected origins', () => {
    const a = Fixture.createRGBFixture('a');
    const b = Fixture.createRGBFixture('b');
    a.fixturePosition = { x: 0.2, y: 0.5 };
    b.fixturePosition = { x: 0.4, y: 0.7 };
    a.positionZ = 0;
    b.positionZ = 0.2;
    const c = faceCenter([a, b], 'left', 1, 1)!;
    // left: u = y, v = −z.
    expect(c.wx).toBeCloseTo(0.6);
    expect(c.wy).toBeCloseTo(-0.1);
    expect(faceCenter([], 'top', 1, 1)).toBeNull();
  });
});
