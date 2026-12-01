// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Fixture } from '~/utils/engine/core/fixture';
import { buildLayoutBin, buildLayoutBinCached, type LayoutFragments } from './binary-encoder';
import { at, bar, movingHead, par } from '~/utils/engine/golden/rig';
import { seededRandom } from '~/utils/engine/perf-test-helpers';

/**
 * `buildLayoutBinCached` (layout packet assembled from cached fixture
 * records) is byte-identical to `buildLayoutBin` after any sequence of
 * moves, inserts, removals and reorders, as long as a changed fixture's
 * record is dropped (what the engine store's shadow does).
 */
describe('buildLayoutBinCached', () => {
  it('equals buildLayoutBin through random edits', () => {
    const rand = seededRandom(7);
    let n = 0;
    const make = (): Fixture => {
      const id = `f${++n}`;
      const p = { x: rand(), y: rand(), rotation: Math.floor(rand() * 360) };
      const k = n % 3;
      return k === 0
        ? bar(id, 1 + Math.floor(rand() * 400), p, 2 + (n % 5), 0.3, ['RED', 'GREEN', 'BLUE'], { RED: at(1) })
        : k === 1
          ? par(id, 1 + Math.floor(rand() * 400), p, ['DIMMER', 'RED', 'GREEN', 'BLUE'], {})
          : movingHead(id, 1 + Math.floor(rand() * 400), p, true, { pan: at(1), tilt: at(2) });
    };
    const cache = new Map<Fixture, Uint8Array>();
    let list: Fixture[] = Array.from({ length: 20 }, make);
    const fragments: LayoutFragments = { get: i => cache.get(list[i]!), set: (i, r) => cache.set(list[i]!, r) };
    for (let step = 0; step < 200; step++) {
      const r = rand();
      if (r < 0.3) {
        const f = list[Math.floor(rand() * list.length)]!;
        f.fixturePosition.x = rand();
        cache.delete(f);
      }
      else if (r < 0.5) list.splice(Math.floor(rand() * (list.length + 1)), 0, make());
      else if (r < 0.7 && list.length > 2) list.splice(Math.floor(rand() * list.length), 1);
      else if (r < 0.85) list = [...list].reverse();
      else {
        const f = list[Math.floor(rand() * list.length)]!;
        f.startAddress = 1 + Math.floor(rand() * 400);
        cache.delete(f);
      }
      expect(buildLayoutBinCached(list, fragments)).toEqual(buildLayoutBin(list));
    }
  });
});
