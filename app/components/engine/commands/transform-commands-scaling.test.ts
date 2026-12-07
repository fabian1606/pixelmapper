// @vitest-environment node
/**
 * `MoveFixture` / `RotateFixture`: one id lookup per apply (was a fixture
 * scan per snapshot) and a Set in the replay factories (was `some` per
 * fixture). Equivalence against the old loops + scaling at 100k fixtures.
 */
import { describe, expect, it } from 'vitest';
import { MoveFixtureCommand, type FixturePositionSnapshot } from './move-fixture-command';
import { RotateFixtureCommand, type FixtureRotationSnapshot } from './rotate-fixture-command';
import { commandFromPayload, type ReplayContext } from './serializable-command';
import type { Fixture } from '~/utils/engine/core/fixture';
import { linearBudgetMs, makeFixtures, makeLightFixtures, seededRandom, timeMs } from '~/utils/engine/perf-test-helpers';

// ── Previous implementation (reference only) ──────────────────────────────

/** Old `MoveFixtureCommand.applySnapshots`. */
function oldMove(fixtures: Fixture[], snapshots: FixturePositionSnapshot[]) {
  for (const snap of snapshots) {
    const f = fixtures.find(f => f.id === snap.id);
    if (f) {
      f.fixturePosition.x = snap.x;
      f.fixturePosition.y = snap.y;
      if (snap.z !== undefined) f.positionZ = snap.z;
    }
  }
}

/** Old `RotateFixtureCommand.applyState`. */
function oldRotate(fixtures: Fixture[], state: FixtureRotationSnapshot[]) {
  for (const snapshot of state) {
    const fixture = fixtures.find(f => f.id === snapshot.id);
    if (fixture) {
      fixture.rotation = snapshot.rotation;
      if (snapshot.tiltX !== undefined) fixture.tiltX = snapshot.tiltX;
      if (snapshot.rollZ !== undefined) fixture.rollZ = snapshot.rollZ;
      if (snapshot.x !== undefined) fixture.fixturePosition.x = snapshot.x;
      if (snapshot.y !== undefined) fixture.fixturePosition.y = snapshot.y;
      if (snapshot.z !== undefined) fixture.positionZ = snapshot.z;
    }
  }
}

/** Old replay factory filter. */
const oldFilter = (flat: Fixture[], after: { id: string | number }[]) => flat.filter(f => after.some(s => s.id === f.id));

/** Comparable transform state. */
const state = (fs: Fixture[]) => fs.map(f => [f.id, f.fixturePosition.x, f.fixturePosition.y, f.positionZ, f.rotation, f.tiltX, f.rollZ]);

const ctx = (flatFixtures: Fixture[]) => ({ flatFixtures, sceneNodes: flatFixtures }) as unknown as ReplayContext;

/** Random snapshots (duplicates, missing ids, optional fields). */
function randomSnaps(fixtures: Fixture[], r: () => number, n: number) {
  return Array.from({ length: n }, () => {
    const id = r() < 0.1 ? 'missing' : fixtures[Math.floor(r() * fixtures.length)]!.id;
    const snap: FixtureRotationSnapshot & FixturePositionSnapshot = { id, x: r(), y: r(), rotation: Math.floor(r() * 360) };
    if (r() < 0.5) snap.z = r();
    if (r() < 0.5) { snap.tiltX = r() * 90; snap.rollZ = r() * 90; }
    return snap;
  });
}

describe('transform commands', () => {
  it('apply the same state as the old per-snapshot scans', () => {
    const r = seededRandom(3);
    for (let round = 0; round < 100; round++) {
      const a = makeFixtures(30, 'x');
      const b = makeFixtures(30, 'x');
      // Duplicate id: both versions must hit the first fixture only.
      b[20]!.id = b[2]!.id;
      a[20]!.id = a[2]!.id;
      const before = randomSnaps(a, r, 2 + Math.floor(r() * 20));
      const after = randomSnaps(a, r, before.length);
      const move = new MoveFixtureCommand(a, before, after);
      move.execute();
      oldMove(b, after);
      expect(state(a)).toEqual(state(b));
      move.undo();
      oldMove(b, before);
      expect(state(a)).toEqual(state(b));
      const rot = new RotateFixtureCommand(a, before, after);
      rot.execute();
      oldRotate(b, after);
      expect(state(a)).toEqual(state(b));
      rot.undo();
      oldRotate(b, before);
      expect(state(a)).toEqual(state(b));
      // Replay factories pick the same fixtures (in list order).
      for (const type of ['MoveFixture', 'RotateFixture']) {
        const cmd = commandFromPayload(type, { before, after }, ctx(a)) as unknown as { fixtures?: Fixture[]; allFixtures?: Fixture[] };
        expect(cmd.fixtures ?? cmd.allFixtures).toEqual(oldFilter(a, after));
      }
    }
  }, 120_000);

  it('moves and rotates 100k fixtures (execute, undo, replay) in linear time', () => {
    const fixtures = makeLightFixtures(100_000, 'f');
    const before = fixtures.map(f => ({ id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y, rotation: 0 }));
    const after = fixtures.map(f => ({ id: f.id, x: f.fixturePosition.x + 0.01, y: f.fixturePosition.y, rotation: 45 }));
    const sample = after.slice(-100);
    const oldMs = timeMs(() => oldMove(fixtures, sample));
    const move = new MoveFixtureCommand(fixtures, before, after);
    const moveMs = timeMs(() => { move.execute(); move.undo(); });
    const rot = new RotateFixtureCommand(fixtures, before, after);
    const rotMs = timeMs(() => { rot.execute(); rot.undo(); });
    const replayMs = timeMs(() => { commandFromPayload('MoveFixture', { before, after }, ctx(fixtures)); });
    console.info(`[perf] MoveFixture 100k: execute+undo ${moveMs.toFixed(0)} ms, rotate execute+undo ${rotMs.toFixed(0)} ms, replay ${replayMs.toFixed(0)} ms; old apply ${oldMs.toFixed(0)} ms per 100 snapshots (≈${(oldMs / 100 * 200_000 / 1000).toFixed(0)} s for execute+undo)`);
    const budget = linearBudgetMs(fixtures.length);
    expect(moveMs).toBeLessThan(budget);
    expect(rotMs).toBeLessThan(budget);
    expect(replayMs).toBeLessThan(budget);
  }, 60_000);
});
