// @vitest-environment node
/**
 * Kind edits of the motion features: the pulse default, the one-shot add
 * on top (`addSegmentOnTop`) and which fields `changeSegmentKind` keeps.
 */
import { describe, expect, it } from 'vitest';
import { createEffect, createMotionSegment } from './defaults';
import { addSegmentOnTop, changeSegmentKind } from './effect-edits';

describe('pulse', () => {
  it('is created without space and with a cyclic envelope', () => {
    const p = createMotionSegment('pulse');
    expect(p.kind).toBe('pulse');
    expect(p.target).toBeUndefined();
    expect(p.envelope.repeat).toBeGreaterThan(1);
  });

  it('is added over the whole section on top of the stack', () => {
    const base = createEffect('intensity', 'motion', ['a']);
    const withTravel = { ...base, motion: { ...base.motion, items: [createMotionSegment('travel', { id: 't', start: 0, end: 0.5 })] } };
    const res = addSegmentOnTop(withTravel, createMotionSegment('pulse', { id: 'p' }));
    const pulse = res.effect.motion.items.find(s => s.id === 'p')!;
    expect([pulse.start, pulse.end, pulse.row]).toEqual([0, 1, 0]);
    expect(res.effect.motion.items.find(s => s.id === 't')!.row).toBe(1);
    expect(res.id).toBe('p');
  });
});

describe('changeSegmentKind with the motion features', () => {
  it('keeps the pass between travel / expand / rotate, drops it for pattern / pulse', () => {
    const fill = createMotionSegment('travel', { pass: 'fill' });
    expect(changeSegmentKind(fill, 'expand').pass).toBe('fill');
    expect('pass' in changeSegmentKind(fill, 'pattern')).toBe(false);
    expect('pass' in changeSegmentKind(fill, 'pulse')).toBe(false);
  });

  it('keeps arms / twist only on rotate and origins only on expand', () => {
    const rot = createMotionSegment('rotate', { arms: 3, twist: 0.5 });
    const exp = changeSegmentKind(rot, 'expand');
    expect('arms' in exp || 'twist' in exp).toBe(false);
    const multi = createMotionSegment('expand', { origins: [{ x: 1, y: 1 }], sequence: 'chain' });
    expect('origins' in changeSegmentKind(multi, 'travel')).toBe(false);
    expect(changeSegmentKind(changeSegmentKind(rot, 'travel'), 'rotate').arms).toBeUndefined();
  });

  it('drops the easing curve for a pulse, keeps it otherwise', () => {
    const curve = [{ pos: 0, value: 0 }, { pos: 1, value: 1 }];
    const t = createMotionSegment('travel', { curve });
    expect(changeSegmentKind(t, 'expand').curve).toEqual(curve);
    expect('curve' in changeSegmentKind(t, 'pulse')).toBe(false);
  });

  it('switches a default envelope into and out of a pulse', () => {
    const travel = createMotionSegment('travel');
    expect(changeSegmentKind(travel, 'pulse').envelope).toEqual(createMotionSegment('pulse').envelope);
    expect(changeSegmentKind(createMotionSegment('pulse'), 'travel').envelope).toEqual(travel.envelope);
    // A user envelope stays.
    const custom = createMotionSegment('travel', { envelope: { attack: 0.1, hold: 0.2, release: 0.3, gap: 0.4, repeat: 2 } });
    expect(changeSegmentKind(custom, 'pulse').envelope).toEqual(custom.envelope);
  });
});
