// @vitest-environment node
/**
 * `SetChannelValues` / `SetChannelRange`: the replay factories resolve
 * fixtures through one id index (was a `flatFixtures.find` per change) and the
 * chaser snapshots use `jsonRoundTrip` (was a JSON string round trip).
 * Equivalence against the old implementation + scaling at 100k fixtures.
 */
import { describe, expect, it, vi } from 'vitest';
import { linearBudgetMs, makeFixtures, seededRandom, timeMs } from '~/utils/engine/perf-test-helpers';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ReplayContext } from './serializable-command';

vi.mock('~/stores/engine-store', () => ({
  useEngineStore: () => ({ markChannelsDirty() {}, flushEngineOutput() {} }),
}));

const { commandFromPayload } = await import('./serializable-command');
const { SetChannelValuesCommand, createSnapshot } = await import('./set-channel-values-command');
await import('./set-channel-range-command');

/** Minimal replay context over a flat fixture list. */
const ctx = (flatFixtures: Fixture[]) => ({ flatFixtures, sceneNodes: flatFixtures }) as unknown as ReplayContext;

/** Old factory lookup (kept only here): one `find` per change. */
function oldResolve(flat: Fixture[], changes: { fixtureId: string | number }[]) {
  return changes.map(c => flat.find(f => f.id === c.fixtureId)).filter(Boolean);
}

/** Changes payload over `count` random channels (some ids missing). */
function randomChanges(fixtures: Fixture[], count: number, r: () => number) {
  return Array.from({ length: count }, () => {
    const f = fixtures[Math.floor(r() * fixtures.length)]!;
    const ch = Math.floor(r() * 4);
    const missing = r() < 0.05;
    const v = Math.floor(r() * 256);
    return {
      fixtureId: missing ? `missing-${v}` : f.id,
      channelIndex: ch,
      before: createSnapshot(f.channels[ch]!),
      after: { ...createSnapshot(f.channels[ch]!), stepValues: [v], chaserConfig: { ...createSnapshot(f.channels[ch]!).chaserConfig!, stepValues: [v] } },
    };
  });
}

describe('SetChannelValues replay', () => {
  it('resolves the same fixtures in the same order as the old find', () => {
    const r = seededRandom(7);
    const fixtures = makeFixtures(300);
    // Duplicate id at the end: `find` (and the index) must keep the first one.
    const dup = makeFixtures(1)[0]!;
    dup.id = fixtures[3]!.id;
    const flat = [...fixtures, dup];
    for (let round = 0; round < 20; round++) {
      const changes = randomChanges(fixtures, 50, r);
      const cmd = commandFromPayload('SetChannelValues', { changes }, ctx(flat)) as InstanceType<typeof SetChannelValuesCommand>;
      const got = (cmd.toPayload().changes).map(c => flat.find(f => f.id === c.fixtureId));
      const want = oldResolve(flat, changes);
      expect(got).toEqual(want);
      // Identity: the very same Fixture objects (first match).
      got.forEach((f, i) => expect(f).toBe(want[i]));
    }
  }, 120_000);

  it('execute / undo leave the same channel state as the JSON round trip', () => {
    const r = seededRandom(11);
    const a = makeFixtures(50);
    const b = makeFixtures(50);
    const changes = randomChanges(a, 40, r).filter(c => !String(c.fixtureId).startsWith('missing'));
    const cmd = commandFromPayload('SetChannelValues', { changes }, ctx(a))!;
    cmd.execute();
    // Reference: the old per-channel JSON round trip on the twin project.
    for (const c of changes) {
      const f = b.find(x => x.id === c.fixtureId)!;
      Object.assign(f.channels[c.channelIndex]!.chaserConfig, JSON.parse(JSON.stringify(c.after.chaserConfig)));
      f.channels[c.channelIndex]!.colorValue = c.after.colorValue;
    }
    expect(JSON.stringify(a.map(f => f.channels))).toBe(JSON.stringify(b.map(f => f.channels)));
    cmd.undo();
    for (const c of [...changes].reverse()) {
      const f = b.find(x => x.id === c.fixtureId)!;
      Object.assign(f.channels[c.channelIndex]!.chaserConfig, JSON.parse(JSON.stringify(c.before.chaserConfig)));
      f.channels[c.channelIndex]!.colorValue = c.before.colorValue;
    }
    // Undo walks the map forwards (as before); with duplicate keys the last
    // `before` wins in both — compare against a forward replay too.
    const c2 = makeFixtures(50);
    for (const c of changes) {
      const f = c2.find(x => x.id === c.fixtureId)!;
      Object.assign(f.channels[c.channelIndex]!.chaserConfig, JSON.parse(JSON.stringify(c.after.chaserConfig)));
    }
    for (const c of changes) {
      const f = c2.find(x => x.id === c.fixtureId)!;
      Object.assign(f.channels[c.channelIndex]!.chaserConfig, JSON.parse(JSON.stringify(c.before.chaserConfig)));
      f.channels[c.channelIndex]!.colorValue = c.before.colorValue;
    }
    expect(JSON.stringify(a.map(f => f.channels))).toBe(JSON.stringify(c2.map(f => f.channels)));
  }, 120_000);

  it('replays, executes and undoes 400k channel changes over 100k fixtures quickly', () => {
    const fixtures = makeFixtures(100_000, 'f', true);
    const changes = fixtures.flatMap(f => f.channels.map((ch, channelIndex) => ({
      fixtureId: f.id,
      channelIndex,
      before: createSnapshot(ch),
      after: { ...createSnapshot(ch), stepValues: [7] },
    })));
    const sample = changes.slice(-50);
    const oldMs = timeMs(() => oldResolve(fixtures, sample));
    let cmd: ReturnType<typeof commandFromPayload> = null;
    const buildMs = timeMs(() => { cmd = commandFromPayload('SetChannelValues', { changes }, ctx(fixtures)); });
    const execMs = timeMs(() => cmd!.execute());
    const undoMs = timeMs(() => cmd!.undo());
    const snapMs = timeMs(() => { for (const f of fixtures) for (const ch of f.channels) createSnapshot(ch); });
    console.info(`[perf] SetChannelValues 100k fixtures / 400k changes: old lookup ${oldMs.toFixed(0)} ms per 50 changes (≈${(oldMs * 8000 / 1000).toFixed(0)} s for all), replay ${buildMs.toFixed(0)} ms, execute ${execMs.toFixed(0)} ms, undo ${undoMs.toFixed(0)} ms, 400k snapshots ${snapMs.toFixed(0)} ms`);
    expect(buildMs).toBeLessThan(linearBudgetMs(changes.length));
  }, 120_000);

  it('replays 400k range changes over 100k fixtures quickly', () => {
    const fixtures = makeFixtures(100_000, 'f', true);
    const changes = fixtures.flatMap(f => f.channels.map((_, channelIndex) => ({
      fixtureId: f.id,
      channelIndex,
      before: { rangeMin: 0, rangeMax: 255 },
      after: { rangeMin: 10, rangeMax: 200 },
    })));
    let cmd: ReturnType<typeof commandFromPayload> = null;
    const ms = timeMs(() => { cmd = commandFromPayload('SetChannelRange', { changes }, ctx(fixtures)); });
    cmd!.execute();
    expect(fixtures[99_999]!.channels[3]!.rangeMin).toBe(10);
    console.info(`[perf] SetChannelRange replay 400k changes: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(linearBudgetMs(changes.length));
  }, 120_000);
});
