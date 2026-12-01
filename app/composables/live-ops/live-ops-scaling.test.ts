/**
 * Live ops that resolve fixtures per entry (`channel.update`, `fixture.drag`,
 * position recall) use one id lookup per apply instead of a fixture scan per
 * entry. Equivalence against the old loops + scaling at 100k fixtures.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowRef } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import { getLiveOpConfig, useLiveBusStore } from '~/stores/live-bus-store';
import { useLiveModeStore } from '~/stores/live-mode-store';
import type { Fixture } from '~/utils/engine/core/fixture';
import { linearBudgetMs, makeFixtures, seededRandom, timeMs } from '~/utils/engine/perf-test-helpers';
import { resetOperationState, stubOperationGlobals } from '~/utils/operations/test-utils';
import { applyMapping } from './apply-mapping';
import './channel-ops';
import './fixture-ops';

beforeAll(stubOperationGlobals);
beforeEach(() => {
  resetOperationState();
  vi.spyOn(useLiveBusStore(), 'dispatch').mockImplementation(() => {});
});

/** Minimal op context over a flat fixture list. */
function opCtx(flatFixtures: Fixture[]) {
  return { engineStore: { flatFixtures, triggerCanvasSync() {}, sceneNodes: shallowRef(flatFixtures) } } as never;
}

/** Comparable state of the fields the ops write. */
const state = (fs: Fixture[]) => fs.map(f => [f.fixturePosition.x, f.fixturePosition.y, f.positionZ, f.channels.map(c => [c.chaserConfig.stepValues.join(','), c.colorValue])]);

// ── Previous implementation (reference only) ──────────────────────────────

/** Old `channel.update` apply. */
function oldChannelUpdate(fixtures: Fixture[], channels: { fixtureId: string | number; channelIndex: number; stepValues: number[]; colorValue: string }[]) {
  for (const entry of channels) {
    const fixture = fixtures.find(f => f.id === entry.fixtureId);
    if (!fixture) continue;
    const channel = fixture.channels[entry.channelIndex];
    if (!channel) continue;
    channel.chaserConfig.stepValues = [...entry.stepValues];
    channel.colorValue = entry.colorValue;
  }
}

/** Old `fixture.drag` apply. */
function oldDrag(flat: Fixture[], fixtures: { id: string | number; x: number; y: number; z?: number }[]) {
  for (const f of fixtures) {
    const target = flat.find(x => x.id === f.id);
    if (target) {
      target.fixturePosition.x = f.x;
      target.fixturePosition.y = f.y;
      if (f.z !== undefined) target.positionZ = f.z;
    }
  }
}

describe('live ops lookups', () => {
  it('channel.update and fixture.drag write the same state as before', () => {
    const r = seededRandom(9);
    for (let round = 0; round < 50; round++) {
      const a = makeFixtures(20, 'q');
      const b = makeFixtures(20, 'q');
      a[15]!.id = a[1]!.id;
      b[15]!.id = b[1]!.id;
      const pick = () => (r() < 0.1 ? 'nope' : a[Math.floor(r() * a.length)]!.id);
      const channels = Array.from({ length: Math.floor(r() * 30) }, () => ({
        fixtureId: pick(), channelIndex: Math.floor(r() * 5), stepValues: [Math.floor(r() * 256)], colorValue: `#${Math.floor(r() * 999)}`,
      }));
      const drags = Array.from({ length: Math.floor(r() * 30) }, () => ({ id: pick(), x: r(), y: r(), ...(r() < 0.5 ? { z: r() } : {}) }));
      getLiveOpConfig('channel.update')!.apply({ channels }, 'u', opCtx(a), 's');
      oldChannelUpdate(b, channels);
      getLiveOpConfig('fixture.drag')!.apply({ fixtures: drags }, 'u', opCtx(a), 's');
      oldDrag(b, drags);
      expect(state(a)).toEqual(state(b));
    }
  }, 120_000);

  it('applies 100k-entry channel updates, drags and a position recall in linear time', () => {
    const fixtures = makeFixtures(100_000, 'f', true);
    const channels = fixtures.map(f => ({ fixtureId: f.id, channelIndex: 1, stepValues: [9], colorValue: '#fff' }));
    const drags = fixtures.map(f => ({ id: f.id, x: 0.5, y: 0.5 }));
    const oldMs = timeMs(() => oldDrag(fixtures, drags.slice(-100)));
    const chMs = timeMs(() => getLiveOpConfig('channel.update')!.apply({ channels }, 'u', opCtx(fixtures), 's'));
    const dragMs = timeMs(() => getLiveOpConfig('fixture.drag')!.apply({ fixtures: drags }, 'u', opCtx(fixtures), 's'));

    // Position recall through the real stores.
    useEngineStore().sceneNodes = fixtures;
    useLiveModeStore().savedPositions = [{
      id: 'pos', name: 'P',
      snapshot: fixtures.map(f => ({ fixtureId: f.id, channelOffset: 2, channelType: 'GREEN', value: 77 })),
    }] as never;
    const recallMs = timeMs(() => applyMapping({ type: 'position-recall', positionId: 'pos' } as never, true, { key: 'k' }));
    expect(fixtures[99_999]!.channels[2]!.chaserConfig.stepValues).toEqual([77]);
    expect(fixtures[99_999]!.channels[1]!.chaserConfig.stepValues).toEqual([9]);

    console.info(`[perf] live ops 100k entries: channel.update ${chMs.toFixed(0)} ms, fixture.drag ${dragMs.toFixed(0)} ms, position recall ${recallMs.toFixed(0)} ms; old drag ${oldMs.toFixed(0)} ms per 100 entries (≈${(oldMs * 1000 / 1000).toFixed(0)} s for 100k)`);
    const budget = linearBudgetMs(fixtures.length);
    expect(chMs).toBeLessThan(budget);
    expect(dragMs).toBeLessThan(budget);
    expect(recallMs).toBeLessThan(budget);
  }, 120_000);
});
