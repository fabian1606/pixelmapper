/**
 * Equivalence tests of the per-call indexes in the operations API and the
 * extension command factory. The pre-index implementations are kept below
 * (test-only) as the reference; on random scenes with duplicate and
 * string/number-mixed ids the indexed code must give the same results,
 * the same commands (payload + live fixture references) and the same errors.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Finding } from '@pixelmapper/agent-kit';
import type { ChannelView } from '@pixelmapper/extension-api';
import type { Command } from '~/components/engine/composables/use-history';
import { useEngineStore } from '~/stores/engine-store';
import { Fixture } from '~/utils/engine/core/fixture';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { findFixtureInTree } from '~/utils/engine/scene-tree';
import type { ModifierInstance } from '~/utils/engine/types';
import { BUILTIN_ALIASES, builtinHash, createModifier } from '~/utils/engine/modifiers';
import { getManifest } from '~/utils/plugins/plugin-store';
import { createCoreCommandFactory, createFixtureResolver } from '~/utils/extensions/core-command-factory';
import { fixtureInfo, readApi, type CoreReadApi } from '../read-api';
import { resetOperationState, stubOperationGlobals } from '../test-utils';
import { channelWriteCommands, type ChannelWrite } from './channels';
import { createIdResolver, createLiveFixtureLookup, indexByStringId } from './fixture-lookup';
import { findFixtures } from './fixtures';
import { resolveItems } from './fixtures-arrange';
import { darkTargetFindings } from './modifier-dark';
import { explicitIds, instanceFindings, offers, targetFixtures } from './modifier-build';
import { paramProblems } from './modifier-params';
import { orientationField } from './orientation';
import { fixtureNotFound } from './shared';

beforeAll(stubOperationGlobals);
beforeEach(resetOperationState);

// ── Random scenes ───────────────────────────────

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

/** Fixture / group ids with duplicates and number/string twins. */
const POOL: Array<string | number> = [1, '1', 2, '2', 'a', 'b', 'c', 'g1', 'g2'];
/** Ids an agent may send (pool + unknown). */
const ASK: Array<string | number> = [...POOL, 'missing', 7];

/** Random tree of RGB fixtures and nested groups (ids may repeat). */
function randomTree(r: () => number, depth = 0): SceneNode[] {
  const out: SceneNode[] = [];
  const n = 1 + Math.floor(r() * 5);
  for (let i = 0; i < n; i++) {
    const id = POOL[Math.floor(r() * POOL.length)]!;
    if (depth < 2 && r() < 0.3) {
      const g = new FixtureGroup(id, `G${id}`);
      for (const child of randomTree(r, depth + 1)) g.addChild(child);
      out.push(g);
    }
    else {
      const f = Fixture.createRGBFixture(id);
      f.name = `F${id}`;
      f.fixturePosition = { x: Math.floor(r() * 4) / 4, y: Math.floor(r() * 4) / 4 };
      out.push(f);
    }
  }
  return out;
}

/** Seeds a random scene into the store. */
function seedRandom(r: () => number): void {
  useEngineStore().sceneNodes = randomTree(r);
}

/** Built-in plugins: a scale-output one and an absolute-output one (lights by itself). */
const SCALE = () => builtinHash(BUILTIN_ALIASES.waveform);
const ABSOLUTE = () => builtinHash(BUILTIN_ALIASES.colorAdjust);

/** Random pick. */
const pick = <T>(r: () => number, list: readonly T[]) => list[Math.floor(r() * list.length)]!;

/** Result or thrown message of `fn` (to compare errors too). */
function outcome<T>(fn: () => T): { ok: T } | { error: string } {
  try {
    return { ok: fn() };
  }
  catch (err) {
    return { error: (err as Error).message };
  }
}

/** Comparable form of commands: payload plus identity of the referenced live fixtures. */
function commandShape(cmd: unknown): unknown {
  const c = cmd as { toPayload(): unknown; snapshots?: Map<{ fixture: Fixture }, unknown>; fixtures?: Fixture[] };
  return { payload: c.toPayload(), refs: c.snapshots ? [...c.snapshots.keys()].map(k => k.fixture) : c.fixtures };
}

// ── Reference (pre-index) implementations ───────

// Old `channels.ts` (verbatim apart from names): `read.fixtures().find` per id, factory per fixture.

/** Parses `#rrggbb` into normalized RGB. */
function parseHex(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** DMX writes per channel index for one fixture. */
function oldWritesFor(read: CoreReadApi, fixtureId: string | number, w: ChannelWrite): { channelIndex: number; value: number }[] {
  const detail = read.fixtureDetail(fixtureId);
  if (!detail) throw new Error(fixtureNotFound(fixtureId));
  const dmx = (v: number) => Math.round(v * 255);
  if (w.color) {
    const [r, g, b] = parseHex(w.color);
    const byType: Record<string, number> = { RED: r, GREEN: g, BLUE: b };
    const out = detail.channels.filter(c => !c.isFine && c.type in byType).map(c => ({ channelIndex: c.index, value: dmx(byType[c.type]!) }));
    if (out.length === 0) throw new Error(`fixture "${String(fixtureId)}" has no RGB channels`);
    return out;
  }
  if (w.value === undefined) throw new Error('channels.set needs `value` (0–1) or `color`');
  if (w.channelIndex !== undefined) {
    if (!detail.channels[w.channelIndex]) throw new Error(`fixture "${String(fixtureId)}" has no channel ${w.channelIndex}`);
    return [{ channelIndex: w.channelIndex, value: dmx(w.value) }];
  }
  if (!w.channelType) throw new Error('channels.set needs `channelType` or `channelIndex`');
  const out = detail.channels.filter(c => !c.isFine && c.type === w.channelType).map(c => ({ channelIndex: c.index, value: dmx(w.value!) }));
  if (out.length === 0) throw new Error(`fixture "${String(fixtureId)}" has no ${w.channelType} channel`);
  return out;
}

function oldChannelWriteCommands(read: CoreReadApi, writes: readonly ChannelWrite[]): { commands: Command[]; written: number } {
  const perFixture = new Map<string | number, Map<number, number>>();
  for (const w of writes) {
    for (const raw of w.fixtureIds) {
      const id = read.fixtures().find(f => String(f.id) === String(raw))?.id;
      if (id === undefined) throw new Error(fixtureNotFound(raw));
      const map = perFixture.get(id) ?? new Map<number, number>();
      for (const { channelIndex, value } of oldWritesFor(read, id, w)) map.set(channelIndex, value);
      perFixture.set(id, map);
    }
  }
  const factory = createCoreCommandFactory();
  const commands: Command[] = [];
  let written = 0;
  for (const [fixtureId, map] of perFixture) {
    const values = [...map].map(([channelIndex, value]) => ({ channelIndex, value }));
    written += values.length;
    commands.push(factory.setChannelValues({ fixtureId, values, description: 'Set channel values' }) as Command);
  }
  return { commands, written };
}

/** Old `resolveItems` (fixtures-arrange). */
function oldResolveItems(read: CoreReadApi, input: { fixtureIds?: (string | number)[]; groupIds?: (string | number)[] }) {
  const all = read.fixtures();
  const seen = new Set<string>();
  const items: Array<{ id: string | number; x: number; y: number }> = [];
  const add = (id: string | number) => {
    const f = all.find(x => String(x.id) === String(id));
    if (!f) throw new Error(fixtureNotFound(id));
    if (seen.has(String(f.id))) return;
    seen.add(String(f.id));
    items.push({ id: f.id, x: f.x, y: f.y });
  };
  for (const id of input.fixtureIds ?? []) add(id);
  for (const g of input.groupIds ?? []) {
    const members = findFixtures(read, { groupId: g });
    if (!members.length && !read.groups().some(x => String(x.id) === String(g))) throw new Error(`group "${String(g)}" not found (use groups.list)`);
    for (const f of members) add(f.id);
  }
  return items;
}

/** Old `explicitIds` (modifier-build). */
function oldExplicitIds(read: CoreReadApi, targets: { fixtureIds?: (string | number)[]; groupIds?: (string | number)[] }) {
  const fixtures = read.fixtures();
  const out = new Map<string, string | number>();
  for (const raw of targets.fixtureIds ?? []) {
    const f = fixtures.find(x => String(x.id) === String(raw));
    if (!f) throw new Error(`fixture "${String(raw)}" not found (use fixtures.find to list ids)`);
    out.set(String(f.id), f.id);
  }
  const groups = read.groups();
  for (const raw of targets.groupIds ?? []) {
    const g = groups.find(x => String(x.id) === String(raw));
    if (!g) throw new Error(`group "${String(raw)}" not found (groups are listed by the project digest)`);
    for (const id of g.fixtureIds) out.set(String(id), id);
  }
  return [...out.values()];
}

/** Old `instanceFindings` (modifier-build), scans per id / rank. */
function oldInstanceFindings(read: CoreReadApi, m: ModifierInstance): Finding[] {
  const entity = [`modifier:${m.id}`];
  const err = (code: string, message: string): Finding => ({ level: 'error', code, message, entityIds: entity });
  const manifest = getManifest(m.plugin);
  if (!manifest) return [err('plugin-not-found', `plugin ${m.plugin} is not available`)];
  const out: Finding[] = [];
  if (!manifest.signatures.includes(m.signature)) out.push(err('signature-not-supported', `"${manifest.name}" supports ${manifest.signatures.join(', ')}, not ${m.signature}`));
  if (m.signature === 'scalar' && m.targetChannels.length === 0) out.push(err('no-target-channels', 'scalar modifiers need channel types; pass targets.channelTypes (e.g. ["DIMMER"])'));
  const fixtures = targetFixtures(read, m.targetFixtureIds);
  const missing = (m.targetFixtureIds ?? []).filter(id => !fixtures.some(f => String(f.id) === String(id)));
  if (missing.length) out.push(err('unknown-fixture', `target fixtures not found: ${missing.map(String).join(', ')}`));
  const matching = fixtures.filter(f => offers(f, m.signature, m.targetChannels));
  if (matching.length === 0) {
    out.push(err('no-targets', `no target fixture offers ${m.signature}${m.signature === 'scalar' ? ` with channels ${m.targetChannels.join(', ')}` : ''}; check targets (fixtures.find with signature/channelType)`));
  }
  else if (matching.length < fixtures.length) {
    const skipped = fixtures.filter(f => !matching.includes(f)).map(f => String(f.id));
    out.push({ level: 'warning', code: 'targets-partly-unsupported', message: `fixtures ${skipped.join(', ')} do not offer ${m.signature} and stay unaffected`, entityIds: entity });
  }
  const strayRanks = Object.keys(m.distribution.order.ranks).filter(id => !fixtures.some(f => String(f.id) === id));
  if (strayRanks.length) out.push({ level: 'warning', code: 'ranks-not-targeted', message: `ranks name fixtures that are not targets and are ignored: ${strayRanks.join(', ')}`, entityIds: entity });
  for (const problem of paramProblems(manifest.params, m.params)) out.push(err('invalid-param', problem));
  const modes = manifest.distribution?.modes;
  if (modes && m.distribution.scope === 'across' && !modes.includes(m.distribution.mode)) out.push(err('spread-not-offered', `"${manifest.name}" offers spread modes ${modes.join(', ')}, not ${m.distribution.mode}`));
  const scopes = manifest.distribution?.scopes;
  if (scopes && !scopes.includes(m.distribution.scope)) out.push(err('spread-not-offered', `"${manifest.name}" offers scopes ${scopes.join(', ')}, not ${m.distribution.scope}`));
  return out;
}

/** Old `setChannelRanges` / `move` of the factory: one tree walk per item. */
function oldRequire(id: string | number): Fixture {
  const f = findFixtureInTree(useEngineStore().sceneNodes as SceneNode[], id);
  if (!f) throw new Error(`[extension-api] fixture "${String(id)}" not found`);
  return f;
}

// ── Tests ───────────────────────────────────────

describe('per-call fixture lookups', () => {
  it('equal the scans they replace on random scenes', () => {
    for (let seed = 1; seed <= 150; seed++) {
      seedRandom(rng(seed));
      const flat = useEngineStore().flatFixtures as Fixture[];
      const live = createLiveFixtureLookup();
      const stored = createIdResolver(readApi);
      const resolver = createFixtureResolver();
      for (const id of ASK) {
        expect(live(id)).toBe(flat.find(f => String(f.id) === String(id)));
        expect(stored(id)).toBe(readApi.fixtures().find(f => String(f.id) === String(id))?.id ?? null);
        const oldInfo = flat.find(f => f.id === id);
        expect(readApi.fixture(id)).toEqual(oldInfo ? fixtureInfo(oldInfo) : null);
        expect(readApi.fixtureDetail(id) === null).toBe(!oldInfo);
        expect(orientationField(id, live)).toEqual(orientationField(id));
        expect(outcome(() => resolver(id))).toEqual(outcome(() => oldRequire(id)));
        if (!('error' in outcome(() => oldRequire(id)))) expect(resolver(id)).toBe(oldRequire(id));
      }
      expect(indexByStringId(readApi.groups()).get('g1')).toEqual(readApi.groups().find(g => String(g.id) === 'g1'));
    }
  });

  it('channelWriteCommands, factory ranges / moves equal the old per-item lookups', () => {
    // Both paths (success and error) must actually be exercised.
    const seen = { ok: 0, error: 0, rangesOk: 0, movesOk: 0 };
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed * 31);
      seedRandom(r);
      const writes: ChannelWrite[] = Array.from({ length: 1 + Math.floor(r() * 3) }, () => ({
        fixtureIds: Array.from({ length: 1 + Math.floor(r() * 4) }, () => pick(r, ASK)),
        ...(r() < 0.5 ? { channelType: pick(r, ['RED', 'DIMMER', 'PAN']), value: r() } : r() < 0.5 ? { color: '#ff8000' } : { channelIndex: Math.floor(r() * 5), value: 0.5 }),
      }));
      const next = outcome(() => {
        const { commands, written } = channelWriteCommands(readApi, writes);
        return { written, commands: commands.map(commandShape) };
      });
      const old = outcome(() => {
        const { commands, written } = oldChannelWriteCommands(readApi, writes);
        return { written, commands: commands.map(commandShape) };
      });
      expect(next, `seed ${seed}`).toEqual(old);
      seen['ok' in next ? 'ok' : 'error']++;

      const factory = createCoreCommandFactory();
      const changes = Array.from({ length: Math.floor(r() * 5) }, () => ({ fixtureId: pick(r, ASK), channelIndex: Math.floor(r() * 5), min: 10, max: 200 }));
      const ranges = outcome(() => commandShape(factory.setChannelRanges({ changes })));
      const oldRanges = outcome(() => {
        const snaps = changes.map((c) => {
          const f = oldRequire(c.fixtureId);
          if (!f.channels[c.channelIndex]) throw new Error(`[extension-api] channel ${c.channelIndex} not found on fixture "${String(c.fixtureId)}"`);
          return f;
        });
        return snaps;
      });
      // Same error, or (when none) the command references the same fixtures in order.
      if ('error' in oldRanges) expect(ranges).toEqual(oldRanges);
      else {
        expect((ranges as { ok: { refs: Fixture[] } }).ok.refs).toEqual(oldRanges.ok);
        seen.rangesOk++;
      }

      const moves = Array.from({ length: 1 + Math.floor(r() * 4) }, () => ({ fixtureId: pick(r, ASK), position: { x: 0.5, y: 0.5 } }));
      const moved = outcome(() => (factory.move({ moves }) as unknown as { fixtures: Fixture[] }).fixtures);
      const oldMoved = outcome(() => moves.map(m => oldRequire(m.fixtureId)));
      expect(moved).toEqual(oldMoved);
      if ('ok' in moved && 'ok' in oldMoved) {
        moved.ok.forEach((f, i) => expect(f).toBe(oldMoved.ok[i]));
        seen.movesOk++;
      }
    }
    expect(Math.min(seen.ok, seen.error, seen.rangesOk, seen.movesOk)).toBeGreaterThan(5);
  });

  it('arrange items, explicit targets, instance and dark findings equal the old scans', () => {
    const seen = { items: 0, ids: 0, findings: 0, dark: 0 };
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed * 101);
      seedRandom(r);
      const input = {
        fixtureIds: Array.from({ length: Math.floor(r() * 4) }, () => pick(r, ASK)),
        groupIds: Array.from({ length: Math.floor(r() * 3) }, () => pick(r, ASK)),
      };
      const items = outcome(() => resolveItems(readApi, input));
      expect(items, `resolveItems ${seed}`).toEqual(outcome(() => oldResolveItems(readApi, input)));
      const explicit = outcome(() => explicitIds(readApi, input));
      expect(explicit, `explicitIds ${seed}`).toEqual(outcome(() => oldExplicitIds(readApi, input)));
      if ('ok' in items && items.ok.length > 1) seen.items++;
      if ('ok' in explicit && explicit.ok.length > 1) seen.ids++;

      const ids = r() < 0.2 ? undefined : Array.from({ length: Math.floor(r() * 5) }, () => pick(r, ASK));
      const m = createModifier(r() < 0.5 ? SCALE() : ABSOLUTE(), {
        targetFixtureIds: ids,
        targetChannels: r() < 0.7 ? ['DIMMER'] : [],
        blendMode: r() < 0.3 ? 'multiply' : 'add',
      });
      m.distribution.order.ranks = Object.fromEntries((ids ?? []).slice(0, 2).map((id, i) => [String(id) + (r() < 0.5 ? '' : 'x'), i]));
      const findings = instanceFindings(readApi, m);
      expect(findings, `instanceFindings ${seed}`).toEqual(oldInstanceFindings(readApi, m));
      if (findings.some(f => f.code === 'unknown-fixture' || f.code === 'ranks-not-targeted' || f.code === 'targets-partly-unsupported')) seen.findings++;

      const below: ModifierInstance[] = Array.from({ length: Math.floor(r() * 3) }, () => createModifier(r() < 0.5 ? SCALE() : ABSOLUTE(), {
        targetFixtureIds: r() < 0.3 ? undefined : Array.from({ length: Math.floor(r() * 4) }, () => pick(r, ASK)),
        targetChannels: ['DIMMER'],
        signature: r() < 0.5 ? 'rgb' : 'scalar',
      }));
      const stack = [...below, m];
      const dark = darkTargetFindings(readApi, m, stack);
      expect(dark, `dark ${seed}`).toEqual(oldDarkTargetFindings(readApi, m, stack));
      if (dark.length) seen.dark++;
    }
    expect(Math.min(seen.items, seen.ids, seen.findings, seen.dark), JSON.stringify(seen)).toBeGreaterThan(5);
  });
});

// ── Old `modifier-dark.ts` (verbatim apart from the name) ──

// ── Channel classes ─────────────────────────────

/** Additive light-emitting color channels (black = all of them at 0). */
const EMITTERS = new Set(['RED', 'GREEN', 'BLUE', 'WHITE', 'WARM_WHITE', 'COOL_WHITE', 'AMBER', 'UV', 'LIME', 'INDIGO']);
/** Color systems the black check cannot judge (subtractive / wheels). */
const OTHER_COLOR = new Set(['CYAN', 'MAGENTA', 'YELLOW', 'COLOR_WHEEL', 'COLOR_PRESET']);

/** Max fixture ids named in a message (the fix JSON lists all). */
const MAX_NAMED = 6;

// ── Helpers ─────────────────────────────────────

/** True when the instance's output lights the driven channels by itself. */
function setsOwnValue(m: ModifierInstance): boolean {
  const output = getManifest(m.plugin)?.output;
  return output === 'absolute' && m.blendMode !== 'multiply';
}

/** True when `m` drives the color (rgb) or the given scalar channel type. */
function drives(m: ModifierInstance, kind: 'DIMMER' | 'color'): boolean {
  if (kind === 'color') return m.signature === 'rgb';
  return m.signature === 'scalar' && m.targetChannels.includes('DIMMER');
}

/** True when `m` targets fixture `id`. */
function targetsFixture(m: ModifierInstance, id: string | number): boolean {
  return !m.targetFixtureIds || m.targetFixtureIds.some(t => String(t) === String(id));
}

/** Short id list for messages. */
function named(ids: readonly string[]): string {
  return ids.length <= MAX_NAMED ? ids.join(', ') : `${ids.slice(0, MAX_NAMED).join(', ')}, … (${ids.length} fixtures)`;
}

/** Non-fine channels of a fixture (empty when unknown). */
function channelsOf(read: CoreReadApi, id: string | number): ChannelView[] {
  return (read.fixtureDetail(id)?.channels ?? []).filter(c => !c.isFine);
}

// ── Check ───────────────────────────────────────

/**
 * `dark-base` warnings for the target fixtures of `m` that stay dark under
 * it: DIMMER base 0, or an all-zero (black) color base — unless `m` itself
 * (absolute output) or a layer below it in `stack` sets that channel.
 */
function oldDarkTargetFindings(read: CoreReadApi, m: ModifierInstance, stack: readonly ModifierInstance[]): Finding[] {
  const manifest = getManifest(m.plugin);
  if (!manifest || m.signature === 'panTilt') return [];
  const below = stack.slice(0, Math.max(0, stack.findIndex(x => x.id === m.id)));
  /** `kind` is lit by `m` itself or an absolute layer below for fixture `id`. */
  const litByLayer = (id: string | number, kind: 'DIMMER' | 'color') =>
    (drives(m, kind) && setsOwnValue(m)) || below.some(x => targetsFixture(x, id) && drives(x, kind) && setsOwnValue(x));

  const dimmerZero: string[] = [];
  const colorBlack: string[] = [];
  for (const f of targetFixtures(read, m.targetFixtureIds)) {
    if (!offers(f, m.signature, m.targetChannels)) continue;
    const channels = channelsOf(read, f.id);
    const dimmers = channels.filter(c => c.type === 'DIMMER');
    if (dimmers.length && dimmers.every(c => c.value === 0) && !litByLayer(f.id, 'DIMMER')) dimmerZero.push(String(f.id));
    const colors = channels.filter(c => EMITTERS.has(c.type));
    const judgeable = colors.length > 0 && !channels.some(c => OTHER_COLOR.has(c.type));
    if (judgeable && colors.every(c => c.value === 0) && !litByLayer(f.id, 'color')) colorBlack.push(String(f.id));
  }

  const why = setsOwnValue(m)
    ? `"${manifest.name}" sets only its own channels`
    : m.blendMode === 'multiply'
      ? `blend "multiply" multiplies with the value below`
      : `"${manifest.name}" has ${manifest.output} output (a fraction of the programmed base value)`;
  const out: Finding[] = [];
  const entityIds = [`modifier:${m.id}`];
  if (dimmerZero.length) {
    const fix = JSON.stringify({ op: 'channels.set', input: { writes: [{ fixtureIds: dimmerZero, channelType: 'DIMMER', value: 1 }] } });
    out.push({
      level: 'warning', code: 'dark-base', entityIds,
      message: `stays dark on ${named(dimmerZero)}: their DIMMER base is 0 and ${why}. Set the dimmer first: ${fix} (or pass "color": "#rrggbb" to modifiers.add/update, which also raises a zero dimmer to full).`,
    });
  }
  if (colorBlack.length) {
    const fix = JSON.stringify({ op: 'channels.set', input: { writes: [{ fixtureIds: colorBlack, color: '#ffffff' }] } });
    out.push({
      level: 'warning', code: 'dark-base', entityIds,
      message: `stays dark on ${named(colorBlack)}: their color base is black (all color channels 0) and ${why}. Set the color first: ${fix} (or pass "color": "#rrggbb" to modifiers.add/update).`,
    });
  }
  return out;
}

// ── Scaling (100k fixtures) ─────────────────────

/** Wall time of `fn` in ms. */
function time(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

/** 100k RGB fixtures in 2,000 groups of 50 (string ids `f<n>`). */
function seedBig(): string[] {
  const ids: string[] = [];
  const nodes: SceneNode[] = [];
  for (let g = 0; g < 2000; g++) {
    const group = new FixtureGroup(`g${g}`, `G${g}`);
    for (let i = 0; i < 50; i++) {
      const id = `f${g * 50 + i}`;
      const f = Fixture.createRGBFixture(id);
      f.fixturePosition = { x: (g % 45) / 45 + i / 2500, y: Math.floor(g / 45) / 45 };
      group.addChild(f);
      ids.push(id);
    }
    nodes.push(group);
  }
  useEngineStore().sceneNodes = nodes;
  return ids;
}

describe('per-call indexes scale linearly', () => {
  it('handles operations over 100k fixtures without per-item scans', () => {
    const ids = seedBig();
    // Old code runs on ids spread over the whole tree (early-exit scans would
    // otherwise look cheap), extrapolated linearly to 100k ids.
    const spread = (n: number) => ids.filter((_, i) => i % (ids.length / n) === 0);
    const sample = spread(200);
    const rows: string[] = [];
    /** Runs new (all ids) and old (`oldCount` ids) and records both. */
    const measure = (name: string, next: () => void, old: () => void, oldCount = sample.length) => {
      const tNew = time(next);
      const tOld = time(old);
      rows.push(`${name}: new ${tNew.toFixed(0)} ms (100k) | old ${tOld.toFixed(0)} ms for ${oldCount} → ~${(tOld * (ids.length / oldCount) / 1000).toFixed(0)} s for 100k`);
      return tNew;
    };
    const factory = createCoreCommandFactory();
    const total = [
      measure('channels.set DIMMER',
        () => channelWriteCommands(readApi, [{ fixtureIds: ids, channelType: 'DIMMER', value: 1 }]),
        () => oldChannelWriteCommands(readApi, [{ fixtureIds: spread(10), channelType: 'DIMMER', value: 1 }]), 10),
      measure('commands.setChannelRanges',
        () => factory.setChannelRanges({ changes: ids.map(fixtureId => ({ fixtureId, channelIndex: 0, min: 1, max: 2 })) }),
        () => sample.forEach(id => oldRequire(id))),
      measure('commands.move',
        () => factory.move({ moves: ids.map(fixtureId => ({ fixtureId, position: { x: 0.5, y: 0.5 } })) }),
        () => sample.forEach(id => oldRequire(id))),
      measure('read.fixture(id) per id',
        () => ids.forEach(id => readApi.fixture(id)),
        () => sample.forEach((id) => { const f = (useEngineStore().flatFixtures as Fixture[]).find(x => x.id === id); if (f) fixtureInfo(f); })),
      measure('orientationField per fixture (fixtures.find)',
        () => { const live = createLiveFixtureLookup(); ids.forEach(id => orientationField(id, live)); },
        () => sample.forEach(id => orientationField(id))),
      measure('fixtures.arrange resolveItems',
        () => resolveItems(readApi, { fixtureIds: ids }),
        () => oldResolveItems(readApi, { fixtureIds: sample })),
      measure('modifiers explicitIds',
        () => explicitIds(readApi, { fixtureIds: ids }),
        () => oldExplicitIds(readApi, { fixtureIds: sample })),
      measure('modifiers instanceFindings',
        () => instanceFindings(readApi, createModifier(SCALE(), { targetFixtureIds: ids, targetChannels: ['DIMMER'] })),
        () => oldInstanceFindings(readApi, createModifier(SCALE(), { targetFixtureIds: sample, targetChannels: ['DIMMER'] }))),
      measure('dark-base check (layer below targets all)',
        () => { const m = createModifier(SCALE(), { targetFixtureIds: ids, targetChannels: ['DIMMER'] }); darkTargetFindings(readApi, m, [createModifier(ABSOLUTE(), { targetFixtureIds: ids, signature: 'rgb' }), m]); },
        () => { const m = createModifier(SCALE(), { targetFixtureIds: sample, targetChannels: ['DIMMER'] }); oldDarkTargetFindings(readApi, m, [createModifier(ABSOLUTE(), { targetFixtureIds: ids, signature: 'rgb' }), m]); }),
    ].reduce((a, b) => a + b, 0);
    console.info(`[per-call indexes, 100k fixtures]\n  ${rows.join('\n  ')}`);
    // Every quadratic path above would take minutes; generous bound for a loaded machine.
    expect(total).toBeLessThan(60_000);
  }, 300_000);
});
