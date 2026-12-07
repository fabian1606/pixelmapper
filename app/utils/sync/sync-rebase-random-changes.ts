import type { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { serializeNode, serializeProject, type ProjectSnapshot, type SerializedFixture, type SerializedGroup, type SerializedNode } from '~/utils/engine/serialize';
import { at, chaser, beats, par } from '~/utils/engine/golden/rig';
import { fx, seg, tex, timing } from '~/utils/engine/golden/effect-builders';
import type { Effect } from '~/utils/effects/types';
import type { ReplayableChange } from '~/utils/sync/project-state-port';

/**
 * Test helpers of `sync-rebase-equivalence.test.ts`: a small seeded base
 * project and random changes with the payloads of the real history
 * commands / persistent live-ops that have rebase adapters
 * (`merge/adapters/*`). Payload shapes mirror the commands' `toPayload()`
 * (`MoveFixture`, `RotateFixture`, `UpdateDmx`, `SetChannelValues`,
 * `SetChannelRange`, `RenameNode`, `DeleteNodes`, `AddFixtures`,
 * `MoveNodes`, `SetEffect`) and the live-op payloads (`engine.bpm`,
 * `channel.update`, `fixture.drag`). Changes are generated from a plain
 * snapshot of the state they apply to, so they are realistic (before
 * values = the state's values). Never imported by app code.
 */

// ── Types ────────────────────────────────────────────────────────────────────

/** Seeded random source in [0, 1). */
export type Rand = () => number;

/** Generation context of one side (remote or pending). */
export interface ChangeSide {
  /** Id prefix of new entities of this side (`r` / `p`), unique ids per side. */
  prefix: string;
  /** Counter for new ids. */
  counter: number;
  /** Fixture ids both sides prefer (provokes conflicts). */
  hot: readonly string[];
}

/** Clock epoch of every base project (fixed: reproducible snapshots). */
export const BASE_EPOCH = 1_700_000_000_000;

// ── Small helpers ────────────────────────────────────────────────────────────

/** Random element of a non-empty list. */
const pick = <T>(rand: Rand, list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;

/** Random integer in [min, max]. */
const int = (rand: Rand, min: number, max: number): number => min + Math.floor(rand() * (max - min + 1));

/** Plain JSON copy. */
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Fixtures of a serialized tree (pre-order). */
function fixturesOf(nodes: readonly SerializedNode[], out: SerializedFixture[] = []): SerializedFixture[] {
  for (const n of nodes) {
    if (n._type === 'group') fixturesOf((n as SerializedGroup).children, out);
    else out.push(n as SerializedFixture);
  }
  return out;
}

/** Groups of a serialized tree (pre-order). */
function groupsOf(nodes: readonly SerializedNode[], out: SerializedGroup[] = []): SerializedGroup[] {
  for (const n of nodes) {
    if (n._type !== 'group') continue;
    out.push(n as SerializedGroup);
    groupsOf((n as SerializedGroup).children, out);
  }
  return out;
}

/** An RGB PAR (static values, sometimes a playing red chaser). */
function rgbPar(rand: Rand, id: string, address: number): Fixture {
  const red = rand() < 0.2 ? chaser([255, int(rand, 0, 255), 40], beats(0.5), beats(0.25)) : at(int(rand, 0, 255));
  const f = par(id, address, { x: rand(), y: rand(), rotation: int(rand, 0, 3) * 45 }, ['RED', 'GREEN', 'BLUE'], { RED: red, GREEN: at(int(rand, 0, 255)), BLUE: at(int(rand, 0, 255)) });
  f.name = `Par ${id}`;
  return f;
}

/** A color effect (texture or motion) on `ids`, ids deterministic per seed. */
function randomEffect(rand: Rand, id: string, ids: string[]): Effect {
  return rand() < 0.5
    ? fx(id, 'color', ids, { texture: [tex('noise', { id: `${id}-tex` })], textureTiming: timing(int(rand, 1, 4)) })
    : fx(id, 'color', ids, { motion: [seg('travel', { id: `${id}-seg`, origin: { x: 0.1, y: 0.5 }, target: { x: 0.9, y: 0.5 } })], motionTiming: timing(int(rand, 1, 4)) });
}

// ── Base project ─────────────────────────────────────────────────────────────

/**
 * Small base project: 6–20 RGB PARs (ids `fx-<n>`), one group holding 2–4
 * of them (sometimes linking a root fixture) and 0–2 effects. Plain JSON.
 */
export function randomBaseProject(rand: Rand): ProjectSnapshot {
  const count = int(rand, 6, 20);
  const fixtures: Fixture[] = [];
  let address = 1;
  for (let i = 1; i <= count; i++) {
    fixtures.push(rgbPar(rand, `fx-${i}`, address));
    address += 3 + (rand() < 0.2 ? int(rand, 1, 5) : 0);
  }
  const group = new FixtureGroup('g-1', 'Group A');
  const memberCount = int(rand, 2, 4);
  const start = int(rand, 0, count - memberCount);
  const members = fixtures.slice(start, start + memberCount);
  const rest = fixtures.filter(f => !members.includes(f));
  for (const m of members) group.addChild(m);
  if (rand() < 0.5 && rest.length > 0) group.setLinks([pick(rand, rest)]);
  group.expanded = rand() < 0.5;
  const nodes: SceneNode[] = [...rest];
  nodes.splice(int(rand, 0, nodes.length), 0, group);
  const ids = fixtures.map(f => String(f.id));
  const effects = Array.from({ length: int(rand, 0, 2) }, (_, k) => randomEffect(rand, `e-${k + 1}`, ids.filter(() => rand() < 0.4)));
  return json(serializeProject(nodes, [], {}, [], [], [], null, 120, BASE_EPOCH, {}, [], [], undefined, effects));
}

// ── Random changes ───────────────────────────────────────────────────────────

/** Change kinds and their weights. */
const KINDS: [string, number][] = [
  ['MoveFixture', 3], ['RotateFixture', 2], ['UpdateDmx', 2], ['SetChannelValues', 4], ['SetChannelRange', 2],
  ['RenameNode', 2], ['DeleteNodes', 2], ['AddFixtures', 1], ['MoveNodes', 1], ['SetEffect', 3],
  ['engine.bpm', 2], ['channel.update', 3], ['fixture.drag', 2],
];
const TOTAL_WEIGHT = KINDS.reduce((s, [, w]) => s + w, 0);

/** Weighted random change kind. */
function randomKind(rand: Rand): string {
  let r = rand() * TOTAL_WEIGHT;
  for (const [kind, w] of KINDS) {
    r -= w;
    if (r < 0) return kind;
  }
  return KINDS[0]![0];
}

/** A fixture of `state`: a hot one (when still present) half of the time. */
function pickFixture(rand: Rand, fixtures: SerializedFixture[], side: ChangeSide): SerializedFixture {
  const hot = fixtures.filter(f => side.hot.includes(String(f.id)));
  return hot.length > 0 && rand() < 0.5 ? pick(rand, hot) : pick(rand, fixtures);
}

/**
 * A random change against `state` (the state it will be applied to). About
 * one in six changes is a no-op (after = before / the current value).
 */
export function randomChange(rand: Rand, state: ProjectSnapshot, side: ChangeSide): ReplayableChange {
  const fixtures = fixturesOf(state.sceneNodes);
  const kind = fixtures.length === 0 ? 'engine.bpm' : randomKind(rand);
  const noop = rand() < 0.16;
  const f = fixtures.length ? pickFixture(rand, fixtures, side) : null!;
  switch (kind) {
    case 'MoveFixture': {
      const before = [{ id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y }];
      const after = noop ? json(before) : [{ id: f.id, x: rand(), y: rand() }];
      return { type: kind, payload: { before, after } };
    }
    case 'RotateFixture': {
      const before = [{ id: f.id, rotation: f.rotation }];
      return { type: kind, payload: { before, after: [{ id: f.id, rotation: noop ? f.rotation : int(rand, 0, 359) }] } };
    }
    case 'UpdateDmx':
      return { type: kind, payload: { fixtureId: f.id, beforeAddress: f.startAddress, afterAddress: noop ? f.startAddress : int(rand, 1, 400) } };
    case 'SetChannelValues': {
      // `createSnapshot(channel)` shape: stepValues + colorValue + full chaserConfig.
      const changes = f.channels.flatMap((ch, channelIndex) => {
        if (rand() < 0.4) return [];
        const before = { stepValues: [...ch.chaserConfig.stepValues], colorValue: ch.colorValue, chaserConfig: json(ch.chaserConfig) };
        const v = noop ? before.stepValues : [int(rand, 0, 255)];
        const after = { stepValues: [...v], colorValue: before.colorValue, chaserConfig: { ...json(before.chaserConfig), stepValues: [...v] } };
        return [{ fixtureId: f.id, channelIndex, before, after }];
      });
      if (changes.length === 0) changes.push({ fixtureId: f.id, channelIndex: 0, before: { stepValues: [...f.channels[0]!.chaserConfig.stepValues], colorValue: f.channels[0]!.colorValue, chaserConfig: json(f.channels[0]!.chaserConfig) }, after: { stepValues: [7], colorValue: f.channels[0]!.colorValue, chaserConfig: { ...json(f.channels[0]!.chaserConfig), stepValues: [7] } } });
      return { type: kind, payload: { changes } };
    }
    case 'SetChannelRange': {
      const channelIndex = int(rand, 0, f.channels.length - 1);
      const ch = f.channels[channelIndex]!;
      const before = { rangeMin: ch.rangeMin ?? 0, rangeMax: ch.rangeMax ?? 255 };
      const after = noop ? { ...before } : { rangeMin: int(rand, 0, 60), rangeMax: int(rand, 180, 255) };
      return { type: kind, payload: { changes: [{ fixtureId: f.id, channelIndex, before, after }] } };
    }
    case 'RenameNode': {
      const groups = groupsOf(state.sceneNodes);
      const node: SerializedNode = groups.length && rand() < 0.3 ? pick(rand, groups) : f;
      // Few names: both sides often pick the same one (no conflict) or differ (conflict).
      return { type: kind, payload: { nodeId: node.id, oldName: node.name, newName: noop ? node.name : pick(rand, ['Left', 'Right', 'Center']) } };
    }
    case 'DeleteNodes':
      // Keep at least two fixtures per side.
      if (fixtures.length <= 2) return { type: 'engine.bpm', payload: { bpm: state.globalBpm ?? 120 } };
      return { type: kind, payload: { nodeIds: [f.id] } };
    case 'AddFixtures': {
      const id = `${side.prefix}-new-${++side.counter}`;
      return { type: kind, payload: { nodes: [json(serializeNode(rgbPar(rand, id, int(rand, 1, 400))))] } };
    }
    case 'MoveNodes': {
      const groups = groupsOf(state.sceneNodes);
      const parent = groups.length && rand() < 0.4 ? pick(rand, groups) : null;
      if (parent && parent.id === f.id) return { type: 'engine.bpm', payload: { bpm: 130 } };
      const size = parent ? parent.children.length : state.sceneNodes.length;
      return { type: kind, payload: { nodeIds: [f.id], parentId: parent?.id ?? null, index: int(rand, 0, size) } };
    }
    case 'SetEffect':
      return { type: kind, payload: setEffectPayload(rand, state, fixtures, side, noop) };
    case 'engine.bpm':
      return { type: kind, payload: { bpm: noop ? (state.globalBpm ?? 120) : pick(rand, [90, 120, 128, 140, 174]) } };
    case 'channel.update': {
      const channelIndex = int(rand, 0, f.channels.length - 1);
      const ch = f.channels[channelIndex]!;
      const stepValues = noop ? [...ch.chaserConfig.stepValues] : [int(rand, 0, 255)];
      return { type: kind, payload: { channels: [{ fixtureId: f.id, channelIndex, stepValues, colorValue: ch.colorValue }] } };
    }
    default: {
      // fixture.drag (absolute positions, sometimes with height).
      const entry: { id: string | number; x: number; y: number; z?: number } = noop
        ? { id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y }
        : { id: f.id, x: rand(), y: rand() };
      if (rand() < 0.3) entry.z = noop ? (f.positionZ ?? 0) : rand() * 0.2;
      return { type: 'fixture.drag', payload: { fixtures: [entry] } };
    }
  }
}

/** `SetEffect` payload (`SetEffectCommand.toPayload`): create, edit or delete. */
function setEffectPayload(rand: Rand, state: ProjectSnapshot, fixtures: SerializedFixture[], side: ChangeSide, noop: boolean) {
  const effects = (state.effects ?? []) as Effect[];
  const ids = fixtures.map(f => String(f.id));
  const r = rand();
  if (effects.length === 0 || r < 0.2) {
    // Create (ids per side: both sides may also create `e-shared`, a same-id create).
    const id = rand() < 0.3 ? 'e-shared' : `${side.prefix}-e-${++side.counter}`;
    const after = json(randomEffect(rand, id, ids.filter(() => rand() < 0.5)));
    return { effectId: id, before: null, after, description: 'Add effect' };
  }
  const target = pick(rand, effects);
  const before = json(target);
  if (r < 0.35) return { effectId: target.id, before, after: null, description: 'Delete effect' };
  const after = json(target);
  if (!noop) {
    if (rand() < 0.5) after.fixtureIds = ids.filter(() => rand() < 0.5);
    else after.texture.timing.speed.beatValue = int(rand, 1, 8);
    if (rand() < 0.3) after.motion.timing.speed.beatValue = int(rand, 1, 8);
  }
  return { effectId: target.id, before, after, description: 'Edit effect' };
}
