/**
 * Step gradients against the real stores (plan §4.6, approved S-B):
 * - deleting a step shifts later gradients down with their steps, as ONE
 *   undo step covering the chasers and the effect (`useTimelineSteps` with
 *   an effect mutator);
 * - "Make solid" removes the gradient and writes the selected stop's values
 *   into the step, as one undo step;
 * - the stop bar actions (add, delete down to one stop → solid).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { effectScope, nextTick, ref } from 'vue';
import { Fixture } from '~/utils/engine/core/fixture';
import { setStepGradient, shiftGradientSteps } from '~/utils/effects/gradient';
import { deleteStep } from '~/utils/effects/step-edits';
import type { StepGradient } from '~/utils/effects/types';

beforeAll(() => {
  vi.stubGlobal('Worker', class { postMessage() {} terminate() {} onmessage = null; onerror = null; });
  vi.stubGlobal('useRoute', () => ({ params: { id: 'p1' }, path: '/project/p1' }));
  vi.stubGlobal('useSupabaseClient', () => ({}));
  vi.stubGlobal('useSupabaseUser', () => ({ value: null }));
});

beforeEach(() => setActivePinia(createPinia()));

/** Gradient red → blue on `stepIndex` over fixtures a, b. */
function redToBlue(stepIndex: number): StepGradient {
  return {
    stepIndex,
    from: { x: 0, y: 0.5 },
    to: { x: 1, y: 0.5 },
    stops: [{ pos: 0, values: { RED: 255, GREEN: 0, BLUE: 0 } }, { pos: 1, values: { RED: 0, GREEN: 0, BLUE: 255 } }],
    fixtureIds: ['a', 'b'],
  };
}

/** Panel on Color for two RGB fixtures with three steps; a gradient on step 2. */
async function setup() {
  const { useEffectEditorStore } = await import('~/stores/effect-editor-store');
  const { useEngineStore } = await import('~/stores/engine-store');
  const { useHistory } = await import('~/components/engine/composables/use-history');
  const { useActiveEffect, useActiveEffectSync } = await import('~/composables/effects/use-active-effect');
  const { useTimelineSteps } = await import('../effect-timeline/use-timeline-steps');
  const { useStepGradient } = await import('./use-step-gradient');
  const editor = useEffectEditorStore();
  const engine = useEngineStore();
  const fixtures = [Fixture.createRGBFixture('a'), Fixture.createRGBFixture('b')];
  for (const f of fixtures) {
    for (const ch of f.channels) {
      ch.chaserConfig.stepsCount = 3;
      ch.chaserConfig.stepValues = [10, 20, 30];
      ch.chaserConfig.isPlaying = true;
    }
  }
  editor.setPanelContext('color', fixtures);
  const step = ref(2);
  const scope = effectScope();
  const { active, port, gradient } = scope.run(() => {
    useActiveEffectSync();
    const active = useActiveEffect();
    return {
      active,
      port: useTimelineSteps(() => fixtures, () => 'color', () => active.effect.value),
      gradient: useStepGradient(step),
    };
  })!;
  await nextTick();
  active.update(e => setStepGradient(e, redToBlue(2)), 'Gradient');
  return { editor, engine, history: useHistory(), active, port, gradient, fixtures, step };
}

const red = (f: Fixture) => f.channels.find(c => c.type === 'RED')!.chaserConfig;

describe('step gradients in the panel', () => {
  it('deleting a step shifts the gradient down in the same undo step', async () => {
    const { engine, history, port, fixtures } = await setup();
    port.commit('Delete Step', c => deleteStep(c, 1), e => shiftGradientSteps(e, 1, -1));
    expect(engine.effects[0]!.gradients![0]!.stepIndex).toBe(1);
    expect(red(fixtures[0]!).stepsCount).toBe(2);

    history.undo();
    expect(engine.effects[0]!.gradients![0]!.stepIndex).toBe(2);
    expect(red(fixtures[0]!).stepsCount).toBe(3);
  });

  it('"Make solid" writes the selected stop into the step; one undo step brings the gradient back', async () => {
    const { engine, editor, history, gradient, fixtures } = await setup();
    editor.setGradientStop(1);
    gradient.makeStepSolid();
    expect(engine.effects[0]!.gradients).toBeUndefined();
    expect(red(fixtures[0]!).stepValues[2]).toBe(0);
    expect(fixtures[1]!.channels.find(c => c.type === 'BLUE')!.chaserConfig.stepValues[2]).toBe(255);

    history.undo();
    expect(engine.effects[0]!.gradients![0]!.stepIndex).toBe(2);
  });

  it('adds a stop at a bar position; deleting down to one stop makes the step solid', async () => {
    const { engine, editor, gradient, fixtures } = await setup();
    gradient.addStop(0.5);
    expect(engine.effects[0]!.gradients![0]!.stops).toHaveLength(3);
    expect(editor.selectedGradientStop).toBe(1);
    gradient.deleteStop(1);
    expect(engine.effects[0]!.gradients![0]!.stops).toHaveLength(2);
    gradient.deleteStop(0);
    expect(engine.effects[0]!.gradients).toBeUndefined();
    // The remaining (blue) stop is the step's color now.
    expect(red(fixtures[0]!).stepValues[2]).toBe(0);
    expect(fixtures[0]!.channels.find(c => c.type === 'BLUE')!.chaserConfig.stepValues[2]).toBe(255);
  });
});
