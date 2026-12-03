/**
 * Pattern panel (view per element): "Lit at once" counts the units of the
 * selected pattern segment in the segment's own view face, not the canvas
 * face or another segment's.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { computed, shallowRef } from 'vue';
import { createEffect, createMotionSegment } from '~/utils/effects/defaults';
import type { Effect, MotionSegment } from '~/utils/effects/types';
import type { ViewFace } from '~/utils/views/view-faces';

/** Faces `patternFixtures` was asked for. */
const faces = vi.hoisted(() => [] as (ViewFace | undefined)[]);

// Records the face and returns no fixtures (the count itself is not under test).
vi.mock('~/utils/effects/pattern-fixtures', () => ({
  patternFixtures: (_fixtures: unknown, face?: ViewFace) => {
    faces.push(face);
    return [];
  },
}));

// Sidebar pattern groups come from the engine store (a worker); none here.
vi.mock('~/components/engine/canvas-tools/use-pattern-groups', () => ({ usePatternGroups: () => computed(() => []) }));

/** The effect the fake `useActiveEffect` shows. */
const effect = shallowRef<Effect | null>(null);

vi.mock('~/composables/effects/use-active-effect', () => ({
  useActiveEffect: () => ({
    effect,
    stepsEffect: effect,
    fixtures: shallowRef([]),
    stepsChaser: shallowRef(null),
    update: () => {},
    preview: () => {},
    commitPreview: () => {},
    cancelPreview: () => {},
  }),
}));

const { usePatternPanel } = await import('./use-pattern-panel');
const { useCanvasViewStore } = await import('~/stores/canvas-view-store');

beforeEach(() => {
  setActivePinia(createPinia());
  faces.length = 0;
});

describe('usePatternPanel unit count', () => {
  it('uses the selected segment\'s face (front), even with the canvas in top', () => {
    const front = createMotionSegment('pattern', { id: 'p-front', view: 'front' });
    const top = createMotionSegment('pattern', { id: 'p-top', row: 1 });
    const e = createEffect('color', 'motion', ['a']);
    e.motion.items = [front, top];
    effect.value = e;
    expect(useCanvasViewStore().face).toBe('top');
    const segment = shallowRef<MotionSegment | null>(front);
    const panel = usePatternPanel(segment);
    void panel.unitCount.value;
    expect(faces).toEqual(['front']);
    // The top segment of the same effect counts in top.
    segment.value = top;
    void panel.unitCount.value;
    expect(faces.at(-1)).toBe('top');
  });
});
