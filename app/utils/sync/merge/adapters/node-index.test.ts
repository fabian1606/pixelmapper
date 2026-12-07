// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { SerializedChannel, SerializedNode } from '~/utils/engine/serialize';
import type { EntityId, MergeConflict } from '../types';
import { deepClone } from '../values';
import type { RebaseAdapter, RebaseState } from './registry';
import { findFixture, findNode, mergeField, ok, removeConflict, skip } from './helpers';
import { indexSceneNodes, lazyFindById } from './node-index';
import { channelUpdateAdapter, setChannelRangeAdapter, setChannelValuesAdapter } from './channels';
import { fixtureDragAdapter, moveFixtureAdapter, rotateFixtureAdapter } from './fixtures';
import { addLinksAdapter, deleteNodesAdapter, groupNodesAdapter, linkAdapter, moveNodesAdapter } from './scene';
import { fixture, group, makeState } from './test-state';

/**
 * Equivalence + scaling tests of the per-call scene index used by the
 * channel / fixture / scene rebase adapters. The pre-index implementations
 * are kept below (test-only) as the reference: the indexed adapters must
 * return deep-equal results (payloads, conflicts, skip reasons) for random
 * trees with duplicate and string/number-mixed ids.
 */

// ── Reference (pre-index) implementations ────────────────────────────────────

type Change<T> = { fixtureId: EntityId; channelIndex: number; before: T; after: T };

/** Old per-channel lookup: one tree walk per change. */
function oldRebasePerChannel<T>(payload: { changes: Change<T>[] }, state: RebaseState, read: (ch: SerializedChannel, c: Change<T>) => T) {
  const conflicts: MergeConflict[] = [];
  const changes: Change<T>[] = [];
  for (const change of payload.changes ?? []) {
    const ch = findFixture(state, change.fixtureId)?.channels?.[change.channelIndex];
    if (!ch) continue;
    const remote = read(ch, change);
    const after = mergeField(change.before, change.after, remote, change.fixtureId, [change.fixtureId, 'channels', change.channelIndex], conflicts) as T;
    changes.push({ ...change, before: remote, after });
  }
  if (changes.length === 0) return skip(payload, 'target channels no longer exist');
  return ok({ ...payload, changes }, conflicts);
}

const oldSetChannelValues: RebaseAdapter = (payload, { current }) => {
  type Snap = { stepValues?: number[]; colorValue: string; chaserConfig?: Record<string, unknown> };
  const strip = (s: Snap) => ({ colorValue: s?.colorValue, chaserConfig: s?.chaserConfig });
  const withSteps = (s: { colorValue: string; chaserConfig?: Record<string, unknown> }, fallback?: number[]) => ({
    stepValues: deepClone((s.chaserConfig?.stepValues as number[] | undefined) ?? fallback ?? []),
    ...s,
  });
  const stripped = { changes: ((payload as { changes: Change<Snap>[] }).changes ?? []).map(c => ({ ...c, before: strip(c.before), after: strip(c.after) })) };
  const res = oldRebasePerChannel(stripped, current, ch => ({ colorValue: ch.colorValue, chaserConfig: deepClone(ch.chaserConfig) }));
  if (res.skipped) return { ...res, payload };
  const rebased = res.payload as { changes: Change<{ colorValue: string; chaserConfig?: Record<string, unknown> }>[] };
  return ok({ ...(payload as object), changes: rebased.changes.map(c => ({ ...c, before: withSteps(c.before), after: withSteps(c.after) })) }, res.conflicts);
};

const oldSetChannelRange: RebaseAdapter = (payload, { current }) =>
  oldRebasePerChannel<Record<string, number>>(payload, current, (ch, change) => {
    const out: Record<string, number> = { rangeMin: ch.rangeMin ?? 0, rangeMax: ch.rangeMax ?? 255 };
    if (change.after?.defaultValue !== undefined || change.before?.defaultValue !== undefined) out.defaultValue = ch.defaultValue;
    return out;
  });

const oldChannelUpdate: RebaseAdapter = (payload: { channels: Array<{ fixtureId: EntityId; channelIndex: number }> }, { current }) => {
  const channels = (payload.channels ?? []).filter(c => findFixture(current, c.fixtureId)?.channels?.[c.channelIndex]);
  return channels.length ? ok({ ...payload, channels }) : skip(payload, 'target channels no longer exist');
};

/** Old per-fixture lookup: one walk + one `before.find` per entry. */
function oldRebasePerFixture<T extends { id: EntityId }>(payload: { before: T[]; after: T[] }, state: RebaseState, read: (f: any, like: T) => T, label: string) {
  const conflicts: MergeConflict[] = [];
  const before: T[] = [];
  const after: T[] = [];
  for (const entry of payload.after ?? []) {
    const f = findFixture(state, entry.id);
    if (!f) continue;
    const base = payload.before?.find(b => b.id === entry.id);
    const remote = read(f, entry);
    before.push(remote);
    after.push(mergeField(base, entry, remote, entry.id, [entry.id], conflicts) as T);
  }
  if (after.length === 0) return skip(payload, `fixtures to ${label} no longer exist`);
  return ok({ ...payload, before, after }, conflicts);
}

const oldMoveFixture: RebaseAdapter = (payload, { current }) => oldRebasePerFixture(payload, current, (f, like: any) => {
  const out: any = { id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y };
  if (like.z !== undefined) out.z = f.positionZ ?? 0;
  return out;
}, 'move');

const oldRotateFixture: RebaseAdapter = (payload, { current }) => oldRebasePerFixture(payload, current, (f, like: any) => {
  const out: any = { id: f.id, rotation: f.rotation };
  if (like.tiltX !== undefined) out.tiltX = f.tiltX ?? 0;
  if (like.rollZ !== undefined) out.rollZ = f.rollZ ?? 0;
  if (like.x !== undefined) out.x = f.fixturePosition.x;
  if (like.y !== undefined) out.y = f.fixturePosition.y;
  return out;
}, 'rotate');

const oldFixtureDrag: RebaseAdapter = (payload, { current }) => {
  const fixtures = (payload.fixtures ?? []).filter((e: { id: EntityId }) => findFixture(current, e.id));
  return fixtures.length ? ok({ ...payload, fixtures }) : skip(payload, 'dragged fixtures no longer exist');
};

const oldDeleteNodes: RebaseAdapter = (payload, { current, previous }) => {
  const conflicts: MergeConflict[] = [];
  const nodeIds = (payload.nodeIds ?? []).filter((id: EntityId) => {
    const node = findNode(current.sceneNodes, id);
    if (!node) return false;
    const before = previous ? findNode(previous.sceneNodes, id) : undefined;
    const conflict = removeConflict(before, node, id, [id]);
    if (conflict) conflicts.push(conflict);
    return !conflict;
  });
  if (nodeIds.length === 0) return skip(payload, 'nodes to delete no longer exist or were modified remotely', conflicts);
  return ok({ ...payload, nodeIds }, conflicts);
};

const oldGroupNodes: RebaseAdapter = (payload, { current }) => {
  const nodeIds = (payload.nodeIds ?? []).filter((id: EntityId) => findNode(current.sceneNodes, id));
  if (nodeIds.length === 0) return skip(payload, 'nodes to group no longer exist');
  const linkIds = payload.linkIds?.filter((id: EntityId) => nodeIds.includes(id));
  return ok(linkIds ? { ...payload, nodeIds, linkIds } : { ...payload, nodeIds });
};

const oldIsGroup = (nodes: SerializedNode[], id: EntityId) => findNode(nodes, id)?._type === 'group';
const oldIsFixture = (nodes: SerializedNode[], id: EntityId) => {
  const node = findNode(nodes, id);
  return !!node && node._type !== 'group';
};

const oldAddLinks: RebaseAdapter = (payload, { current }) => {
  if (!oldIsGroup(current.sceneNodes, payload.groupId)) return skip(payload, `group ${payload.groupId} no longer exists`);
  const fixtureIds = (payload.fixtureIds ?? []).filter((id: EntityId) => oldIsFixture(current.sceneNodes, id));
  if (fixtureIds.length === 0) return skip(payload, 'fixtures to link no longer exist');
  return ok({ ...payload, fixtureIds });
};

const oldLink: RebaseAdapter = (payload, { current }) => {
  if (!oldIsGroup(current.sceneNodes, payload.groupId)) return skip(payload, `group ${payload.groupId} no longer exists`);
  if (!oldIsFixture(current.sceneNodes, payload.fixtureId)) return skip(payload, `fixture ${payload.fixtureId} no longer exists`);
  return ok(payload);
};

const oldMoveNodes: RebaseAdapter = (payload, { current }) => {
  if (payload.parentId != null && findNode(current.sceneNodes, payload.parentId)?._type !== 'group') {
    return skip(payload, `target group ${payload.parentId} no longer exists`);
  }
  const nodeIds = (payload.nodeIds ?? []).filter((id: EntityId) => findNode(current.sceneNodes, id));
  if (nodeIds.length === 0) return skip(payload, 'nodes to move no longer exist');
  return ok({ ...payload, nodeIds });
};

// ── Random data ──────────────────────────────────────────────────────────────

/** Small deterministic PRNG (mulberry32). */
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

/** Id pool with duplicates and number/string twins (`1` vs `'1'`). */
const POOL: EntityId[] = [1, '1', 2, '2', 'a', 'b', 'c', 'g1', 'g2', 3, 'x'];

/** Random channel. */
function randomChannel(r: () => number): SerializedChannel {
  const v = Math.floor(r() * 3) * 100;
  return {
    type: 'RED', addressOffset: 0, role: 'color' as never, colorValue: r() < 0.5 ? '#ff0000' : '#00ff00',
    defaultValue: v, ...(r() < 0.5 ? { rangeMin: v, rangeMax: 255 } : {}),
    chaserConfig: { stepValues: [v, 255 - v], activeEditStep: 0 },
  };
}

/** Random tree (duplicate ids, nested groups, fixtures and groups sharing ids). */
function randomTree(r: () => number, depth = 0): SerializedNode[] {
  const out: SerializedNode[] = [];
  const n = Math.floor(r() * 5);
  for (let i = 0; i < n; i++) {
    const id = POOL[Math.floor(r() * POOL.length)]!;
    if (depth < 3 && r() < 0.3) out.push(group(id, randomTree(r, depth + 1)));
    else {
      out.push(fixture(id, {
        name: r() < 0.5 ? 'n' : 'm',
        fixturePosition: { x: Math.floor(r() * 3), y: Math.floor(r() * 3) },
        rotation: Math.floor(r() * 3) * 90,
        channels: Array.from({ length: Math.floor(r() * 3) }, () => randomChannel(r)),
      }));
    }
  }
  return out;
}

/** Random pick from the pool (plus an id that never exists). */
const pick = (r: () => number) => (r() < 0.1 ? 'missing' : POOL[Math.floor(r() * POOL.length)]!);

/** Random list of `n` items. */
const list = <T>(r: () => number, n: number, make: () => T) => Array.from({ length: Math.floor(r() * n) }, make);

// ── Tests ────────────────────────────────────────────────────────────────────

describe('scene node index', () => {
  it('matches findNode for every id on random trees', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const tree = randomTree(r);
      const index = indexSceneNodes(tree);
      for (const id of [...POOL, 'missing']) expect(index.get(id)).toBe(findNode(tree, id));
    }
  });

  it('lazyFindById matches find, including the throw on a nullish entry', () => {
    const items = [{ id: 1 }, { id: '1' }, { id: 1 }, null as unknown as { id: number }, { id: 2 }];
    const find = lazyFindById(items);
    expect(find(1)).toBe(items[0]);
    expect(find('1')).toBe(items[1]);
    expect(() => find(2)).toThrow(TypeError);
    expect(() => items.find(b => b.id === 2)).toThrow(TypeError);
    expect(lazyFindById(undefined)(1)).toBeUndefined();
  });

  it('indexed adapters equal the reference implementations on random input', () => {
    const pairs: Array<[string, RebaseAdapter, RebaseAdapter, (r: () => number) => unknown]> = [
      ['SetChannelValues', setChannelValuesAdapter, oldSetChannelValues, r => ({
        changes: list(r, 8, () => {
          const before = { colorValue: '#ff0000', chaserConfig: { stepValues: [Math.floor(r() * 3) * 100], activeEditStep: 0 } };
          const after = r() < 0.5 ? deepClone(before) : { colorValue: '#0000ff', chaserConfig: { stepValues: [7], activeEditStep: 0 } };
          return { fixtureId: pick(r), channelIndex: Math.floor(r() * 3), before, after };
        }),
        description: 'd',
      })],
      ['SetChannelRange', setChannelRangeAdapter, oldSetChannelRange, r => ({
        changes: list(r, 8, () => ({
          fixtureId: pick(r), channelIndex: Math.floor(r() * 3),
          before: { rangeMin: 0, rangeMax: 255, ...(r() < 0.3 ? { defaultValue: 0 } : {}) },
          after: { rangeMin: Math.floor(r() * 3) * 100, rangeMax: 255 },
        })),
      })],
      ['channel.update', channelUpdateAdapter, oldChannelUpdate, r => ({ channels: list(r, 8, () => ({ fixtureId: pick(r), channelIndex: Math.floor(r() * 3) })) })],
      ['MoveFixture', moveFixtureAdapter, oldMoveFixture, r => ({
        before: list(r, 6, () => ({ id: pick(r), x: Math.floor(r() * 3), y: 0 })),
        after: list(r, 6, () => ({ id: pick(r), x: Math.floor(r() * 3), y: Math.floor(r() * 3), ...(r() < 0.3 ? { z: 1 } : {}) })),
      })],
      ['RotateFixture', rotateFixtureAdapter, oldRotateFixture, r => ({
        before: r() < 0.2 ? undefined : list(r, 6, () => ({ id: pick(r), rotation: Math.floor(r() * 3) * 90 })),
        after: list(r, 6, () => ({ id: pick(r), rotation: Math.floor(r() * 3) * 90, ...(r() < 0.3 ? { tiltX: 5, x: 1 } : {}) })),
      })],
      ['fixture.drag', fixtureDragAdapter, oldFixtureDrag, r => ({ fixtures: list(r, 8, () => ({ id: pick(r), x: 0, y: 0 })) })],
      ['DeleteNodes', deleteNodesAdapter, oldDeleteNodes, r => ({ nodeIds: list(r, 8, () => pick(r)) })],
      ['GroupNodes', groupNodesAdapter, oldGroupNodes, r => ({
        nodeIds: list(r, 8, () => pick(r)), groupId: 'new', groupName: 'N',
        ...(r() < 0.5 ? { linkIds: list(r, 8, () => pick(r)) } : {}),
      })],
      ['AddLinks', addLinksAdapter, oldAddLinks, r => ({ groupId: pick(r), fixtureIds: list(r, 8, () => pick(r)), index: 0 })],
      ['RemoveLink', linkAdapter, oldLink, r => ({ groupId: pick(r), fixtureId: pick(r) })],
      ['MoveNodes', moveNodesAdapter, oldMoveNodes, r => ({ nodeIds: list(r, 8, () => pick(r)), parentId: r() < 0.5 ? null : pick(r), index: 0 })],
    ];
    for (const [name, next, old, makePayload] of pairs) {
      for (let seed = 1; seed <= 200; seed++) {
        const r = rng(seed * 7919 + name.length);
        const current = makeState({ sceneNodes: randomTree(r) });
        const previous = r() < 0.5 ? makeState({ sceneNodes: randomTree(r) }) : undefined;
        const payload = makePayload(r);
        const expected = old(deepClone(payload), { current, previous });
        const actual = next(deepClone(payload), { current, previous });
        expect(actual, `${name} seed ${seed}`).toEqual(expected);
      }
    }
  });
});

// ── Scaling ──────────────────────────────────────────────────────────────────

/** 2,000 groups × 170 single-channel fixtures (340k fixtures). */
function bigState(): RebaseState {
  const groups: SerializedNode[] = [];
  for (let g = 0; g < 2000; g++) {
    const kids: SerializedNode[] = [];
    for (let i = 0; i < 170; i++) {
      kids.push({ _type: 'fixture', id: `f${g}-${i}`, fixturePosition: { x: 0, y: 0 }, rotation: 0, channels: [{ rangeMin: 0, rangeMax: 255 }] } as unknown as SerializedNode);
    }
    groups.push({ _type: 'group', id: `g${g}`, name: 'G', expanded: true, children: kids } as SerializedNode);
  }
  return makeState({ sceneNodes: groups });
}

/** Wall time of `fn` in ms. */
function time(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

describe('rebase adapters scale linearly', () => {
  it('rebases 100k channel / fixture / node changes against 340k fixtures quickly', () => {
    const current = bigState();
    const ids = Array.from({ length: 100_000 }, (_, k) => `f${(k * 7) % 2000}-${k % 170}`);
    const range = { changes: ids.map(fixtureId => ({ fixtureId, channelIndex: 0, before: { rangeMin: 0, rangeMax: 255 }, after: { rangeMin: 10, rangeMax: 200 } })) };
    const move = { before: ids.map(id => ({ id, x: 0, y: 0 })), after: ids.map(id => ({ id, x: 1, y: 0 })) };
    const del = { nodeIds: ids };
    const tRange = time(() => expect(setChannelRangeAdapter(range, { current }).skipped).toBeUndefined());
    const tMove = time(() => expect(moveFixtureAdapter(move, { current }).skipped).toBeUndefined());
    const tDelete = time(() => expect(deleteNodesAdapter(del, { current, previous: current }).skipped).toBeUndefined());
    // Reference: the old adapters on 200 changes (one full walk each; ×500 at full size).
    const small = (n: number) => ({ changes: range.changes.slice(0, n) });
    const tOldRange = time(() => oldSetChannelRange(small(200), { current }));
    const tOldMove = time(() => oldMoveFixture({ before: move.before.slice(0, 200), after: move.after.slice(0, 200) }, { current }));
    console.info(`[rebase 100k changes / 340k fixtures] SetChannelRange ${tRange.toFixed(0)} ms (old, 200 changes: ${tOldRange.toFixed(0)} ms), MoveFixture ${tMove.toFixed(0)} ms (old, 200: ${tOldMove.toFixed(0)} ms), DeleteNodes ${tDelete.toFixed(0)} ms`);
    // Quadratic would take many minutes; generous bound for a shared machine.
    expect(tRange + tMove + tDelete).toBeLessThan(20_000);
  }, 60_000);
});
