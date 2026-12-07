import { describe, expect, it } from 'vitest';
import { randomProjectState, Rng, snapshotOfState, type ProjectState } from '~/utils/engine/random-project';
import { collectFixtures } from '~/utils/engine/scene-tree';
import { docContentHash, snapshotContentHash } from '~/utils/sync/snapshot-content-hash';
import { LiveDoc } from '~/utils/sync/snapshot-doc/live-doc';
import { docFromSnapshot, snapshotFromDoc, type SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { STATE_VARIANTS } from '~/utils/sync/snapshot-hash-variants';

/**
 * Hash equality semantics: the doc hash tree (`docContentHash`) vs the
 * former whole-snapshot hash (`snapshotContentHash`).
 *
 * For random projects (`randomProjectState`) and variants of them (same
 * content rebuilt with shuffled key orders, only volatile fields changed,
 * single-field content changes), two states must hash equal with the new
 * hash exactly when they hash equal with the old one, and as expected for
 * the variant. The new hash is taken of a `LiveDoc` capture of the live
 * objects and of `docFromSnapshot` of the plain snapshot (both must agree).
 * Also: a `LiveDoc` capture after edits (with the store's hints) equals a
 * fresh capture.
 *
 * `PM_SEEDS=a,b` runs only those seeds (repro).
 */

// ── Seeds ────────────────────────────────────────────────────────────────────

const SEEDS = process.env.PM_SEEDS
  ? process.env.PM_SEEDS.split(',').map(Number)
  : Array.from({ length: 25 }, (_, i) => i + 1);

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Plain JSON copy (the form every save path persisted). */
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** LiveDoc over a project state (what the engine store builds over its refs). */
function liveDocOf(state: ProjectState): LiveDoc {
  return new LiveDoc({ parts: () => state, fixtures: () => collectFixtures(state.sceneNodes) });
}

/** Old and new hashes of a state; asserts the two new routes agree. */
async function hashes(state: ProjectState, label: string): Promise<{ old: string; next: string; doc: SnapshotDoc }> {
  const plain = snapshotOfState(state);
  const doc = liveDocOf(state).capture();
  const old = await snapshotContentHash(plain);
  const next = await docContentHash(doc);
  expect(await docContentHash(docFromSnapshot(json(plain))), `docFromSnapshot hash = LiveDoc hash (${label})`).toBe(next);
  return { old, next, doc };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('content hash: doc hash tree has the former equality semantics', () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}: every variant`, async () => {
      const a = await hashes(randomProjectState(seed), `seed ${seed} original`);
      // Same seed, fresh objects: identical content.
      const again = await hashes(randomProjectState(seed), `seed ${seed} rebuilt`);
      expect(again.old).toBe(a.old);
      expect(again.next).toBe(a.next);

      let applied = 0;
      for (const variant of STATE_VARIANTS) {
        const state = randomProjectState(seed);
        const touched = variant.mutate(state, new Rng(seed * 31 + applied));
        if (touched === false) continue;
        applied++;
        const label = `seed ${seed}, ${variant.name}`;
        const b = await hashes(state, label);
        const oldEqual = a.old === b.old;
        const newEqual = a.next === b.next;
        expect(newEqual, `new hash equality = old hash equality (${label})`).toBe(oldEqual);
        expect(oldEqual, `old hash equality as expected (${label})`).toBe(!variant.changesContent);
      }
      expect(applied).toBeGreaterThan(8);
    });

    it(`seed ${seed}: incremental capture after edits = fresh capture`, async () => {
      const state = randomProjectState(seed);
      const live = liveDocOf(state);
      live.capture();
      // Apply every applicable variant in turn, hinting what it touched.
      STATE_VARIANTS.forEach((variant, i) => {
        const touched = variant.mutate(state, new Rng(seed * 97 + i));
        if (touched === false) return;
        live.note(touched);
        const incremental = live.capture();
        const fresh = liveDocOf(state).capture();
        expect(json(snapshotFromDoc(incremental)), `seed ${seed}, after ${variant.name}`).toEqual(json(snapshotFromDoc(fresh)));
        expect(json(snapshotFromDoc(incremental)), `seed ${seed}, after ${variant.name} (vs serializeProject)`).toEqual(json(snapshotOfState(state)));
      });
      const final = live.capture();
      expect(await docContentHash(final)).toBe(await docContentHash(liveDocOf(state).capture()));
      expect(await docContentHash(final)).toBe(await docContentHash(docFromSnapshot(json(snapshotOfState(state)))));
    });
  }
});
