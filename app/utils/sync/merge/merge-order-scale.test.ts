// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { EntityId } from './types';
import { rootContext } from './context';
import { mergeOrder } from './merge-order';

/**
 * `mergeOrder` inserts local-only ids with a linked list instead of
 * `indexOf` + `splice` per id. The old ordering code is kept below as the
 * reference; random lists must give identical orders and conflicts, and many
 * insertions must stay linear.
 */

// ── Reference (old) implementation ───────────────────────────────────────────

/** Old `insertMissing`: backward scan with `indexOf`, then `splice`. */
function oldInsertMissing(result: EntityId[], source: EntityId[], kept: Set<EntityId>): void {
  const placed = new Set(result);
  source.forEach((id, index) => {
    if (!kept.has(id) || placed.has(id)) return;
    let at = 0;
    for (let i = index - 1; i >= 0; i--) {
      const pos = result.indexOf(source[i]!);
      if (pos !== -1) { at = pos + 1; break; }
    }
    result.splice(at, 0, id);
    placed.add(id);
  });
}

/** Old `mergeOrder` (unchanged except for `insertMissing`). */
function oldMergeOrder(base: EntityId[], local: EntityId[], remote: EntityId[], kept: Set<EntityId>, ctx: ReturnType<typeof rootContext>): EntityId[] {
  const localSet = new Set(local);
  const remoteSet = new Set(remote);
  const common = new Set(base.filter(id => localSet.has(id) && remoteSet.has(id)));
  const f = (l: EntityId[]) => l.filter(id => common.has(id));
  const same = (a: EntityId[], b: EntityId[]) => a.length === b.length && a.every((id, i) => id === b[i]);
  const [bc, lc, rc] = [f(base), f(local), f(remote)];
  const lr = !same(bc, lc);
  const rr = !same(bc, rc);
  let useLocal = lr && !rr;
  if (lr && rr && !same(lc, rc)) {
    useLocal = true;
    ctx.conflicts.push({ entityId: ctx.entityId, path: ctx.path, base: bc, local: lc, remote: rc, kind: 'order' });
  }
  const result = (useLocal ? local : remote).filter(id => kept.has(id));
  oldInsertMissing(result, useLocal ? remote : local, kept);
  return result;
}

// ── Random data ──────────────────────────────────────────────────────────────

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random subset of `ids` in random order (unique, like entity lists). */
function shuffledSubset(r: () => number, ids: EntityId[]): EntityId[] {
  const out = ids.filter(() => r() < 0.7);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('mergeOrder', () => {
  it('equals the old splice implementation on random lists', () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const r = rng(seed);
      const universe: EntityId[] = Array.from({ length: 1 + Math.floor(r() * 12) }, (_, i) => (i % 3 === 0 ? i : `e${i}`));
      const base = shuffledSubset(r, universe);
      const local = r() < 0.3 ? [...base] : shuffledSubset(r, universe);
      const remote = r() < 0.3 ? [...base] : shuffledSubset(r, universe);
      const kept = new Set([...local, ...remote].filter(() => r() < 0.85));
      const a = rootContext({});
      const b = rootContext({});
      expect(mergeOrder(base, local, remote, kept, a), `seed ${seed}`).toEqual(oldMergeOrder(base, local, remote, kept, b));
      expect(a.conflicts).toEqual(b.conflicts);
    }
  });

  it('inserts 100k local additions into 340k remote ids linearly', () => {
    const remote = Array.from({ length: 340_000 }, (_, i) => `r${i}`);
    // Local additions interleaved every 3 remote ids, plus a block at the front.
    const local: EntityId[] = [];
    for (let i = 0; i < 300_000; i++) {
      local.push(`r${i}`);
      if (i % 3 === 0) local.push(`l${i}`);
    }
    const base = remote.slice(0, 300_000);
    const kept = new Set([...remote, ...local]);
    const t0 = performance.now();
    const out = mergeOrder(base, local, remote, kept, rootContext({}));
    const tNew = performance.now() - t0;
    // Old code on a 1/10 problem (quadratic: ~100× more at full size).
    const t1 = performance.now();
    oldMergeOrder(base.slice(0, 30_000), local.slice(0, 40_000), remote.slice(0, 34_000), new Set([...remote.slice(0, 34_000), ...local.slice(0, 40_000)]), rootContext({}));
    const tOld = performance.now() - t1;
    console.info(`[mergeOrder 340k remote + 100k local additions] new ${tNew.toFixed(0)} ms; old on 1/10 size ${tOld.toFixed(0)} ms`);
    expect(out.length).toBe(kept.size);
    // Linear: well under a second on an idle machine; the old splice code
    // needs minutes at this size. Generous bound for a loaded shared machine.
    expect(tNew).toBeLessThan(30_000);
  }, 120_000);
});
