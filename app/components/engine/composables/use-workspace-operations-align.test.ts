/**
 * Align / distribute over a huge selection: bounds are computed pairwise
 * (was `Math.min(...values)`, which throws a RangeError above ~100k values)
 * and the resulting MoveFixture applies through one id lookup.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { computed, ref, shallowRef } from 'vue';
import type { SceneNode } from '~/utils/engine/core/group';
import { linearBudgetMs, makeFixtures, makeLightFixtures, timeMs } from '~/utils/engine/perf-test-helpers';
import { resetOperationState, stubOperationGlobals } from '~/utils/operations/test-utils';
import { useWorkspaceOperations } from './use-workspace-operations';

beforeAll(stubOperationGlobals);
beforeEach(resetOperationState);

describe('handleAlign', () => {
  it('distributes a small selection exactly as before', () => {
    const fixtures = makeFixtures(5, 'a', true);
    fixtures.forEach((f, i) => { f.fixturePosition = { x: [0.9, 0.1, 0.5, 0.3, 0.2][i]!, y: 0.5 }; });
    const nodes = shallowRef<SceneNode[]>(fixtures);
    const ops = useWorkspaceOperations(nodes, ref(new Set(fixtures.map(f => f.id))), computed(() => fixtures));
    ops.handleAlign('distribute-x');
    // Sorted by x, spread evenly from min (0.1) to max (0.9).
    expect(fixtures.map(f => Math.round(f.fixturePosition.x * 1000) / 1000)).toEqual([0.9, 0.1, 0.7, 0.5, 0.3]);
  });

  it('centers 150k selected fixtures without overflowing and in linear time', () => {
    const fixtures = makeLightFixtures(150_000, 'f');
    const nodes = shallowRef<SceneNode[]>(fixtures);
    const ops = useWorkspaceOperations(nodes, ref(new Set(fixtures.map(f => f.id))), computed(() => fixtures));
    const ms = timeMs(() => ops.handleAlign('center-x'));
    const xs = new Set(fixtures.map(f => f.fixturePosition.x));
    expect(xs.size).toBe(1);
    console.info(`[perf] align center-x 150k fixtures: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(linearBudgetMs(fixtures.length));
  }, 120_000);
});
