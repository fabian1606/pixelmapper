import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick, ref } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { SceneNode } from '~/utils/engine/core/group';
import type { Effect } from '~/utils/effects/types';
import { at, bar, beats, chaser, FULL, par } from '~/utils/engine/golden/rig';
import { fx, seg, timing } from '~/utils/engine/golden/effect-builders';
import { seededRandom } from '~/utils/engine/perf-test-helpers';
import { fixtureJson } from './fixture-fragment';
import { forEachFragment, snapshotFromDoc, type SnapshotDoc } from './snapshot-doc';
import { docContentHash } from '../snapshot-content-hash';

/**
 * Randomized check of the save path's fragment cache on a REAL engine store:
 * after every edit (commands, undo / redo, hinted and unhinted drags and
 * value writes, effects with cycles / gradients, base values, renames inside
 * composites, grouping, links, reorder, doc round trips) the store's
 * incremental capture (`captureProjectDoc`, cached fragments) must equal a
 * fresh serialization of the live model: every fragment is the canonical
 * text of `serializeFixture`, the scene equals `serializeNode` of the tree,
 * and the content hash equals the hash of a fresh doc.
 */

// ── Fake worker ──────────────────────────────────────────────────────────────

/** Engine worker stand-in (packets are ignored; only the model matters here). */
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  static all: FakeWorker[] = [];
  constructor() { FakeWorker.all.push(this); }
  postMessage() {}
  terminate() {}
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Lets watchers, the flush throttle (16 ms) and the microtask dispatch run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await nextTick();
  await sleep(24);
  for (let i = 0; i < 3; i++) await nextTick();
}


// ── Test ─────────────────────────────────────────────────────────────────────

describe('save path: incremental capture = fresh serialization (real store, randomized)', () => {
  for (const seed of (process.env.PM_SEEDS ?? '11,12,13').split(',').map(Number)) {
    it(`seed ${seed}`, async () => {
      vi.resetModules();
      globalThis.indexedDB = new IDBFactory();
      const g = globalThis as Record<string, unknown>;
      g.Worker = FakeWorker;
      g.fetch = async () => new Response(null, { status: 404 });
      g.useSupabaseClient = () => ({ auth: { getSession: async () => ({ data: { session: null } }), onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) } });
      g.useSupabaseUser = () => ref(null);
      g.useRuntimeConfig = () => ({ public: { supabase: { url: 'http://localhost' } } });
      g.useRouter = () => ({ push() {} });
      setActivePinia(createPinia());

      const { useEngineStore } = await import('~/stores/engine-store');
      const { useHistory } = await import('~/components/engine/composables/use-history');
      const { serializeProject, serializeFixture, deserializeFixture, serializeNode } = await import('~/utils/engine/serialize');
      /** Fresh plain scene of the live tree (the old serializer). */
      const freshScene = (nodes: readonly SceneNode[]): unknown => JSON.parse(JSON.stringify(nodes.map(serializeNode)));
      const { SetChannelValuesCommand, createSnapshot } = await import('~/components/engine/commands/set-channel-values-command');
      const { MoveFixtureCommand } = await import('~/components/engine/commands/move-fixture-command');
      const { RotateFixtureCommand } = await import('~/components/engine/commands/rotate-fixture-command');
      const { AddFixturesCommand } = await import('~/components/engine/commands/add-fixture-command');
      const { DeleteNodesCommand } = await import('~/components/engine/commands/delete-node-command');
      const { UpdateDmxCommand } = await import('~/components/engine/commands/update-dmx-command');
      const { RenameNodeCommand } = await import('~/components/engine/commands/rename-command');
      const { CompositeCommand } = await import('~/components/engine/commands/composite-command');
      const { GroupNodesCommand, UngroupNodesCommand } = await import('~/components/engine/commands/group-command');
      const { AddLinksCommand } = await import('~/components/engine/commands/link-commands');
      const { collectFixtures } = await import('~/utils/engine/scene-tree');
      // The store's module instances (after `resetModules`): `instanceof` must match them.
      const { FixtureGroup } = await import('~/utils/engine/core/group');
      type FixtureGroup = InstanceType<typeof FixtureGroup>;

      const store = useEngineStore();
      const history = useHistory();
      const init = store.initEngine();
      for (const w of FakeWorker.all) w.onmessage?.({ data: { type: 'ready' } } as MessageEvent);
      await init;

      const rand = seededRandom(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
      let nextId = 0;
      let nextAddress = 1;
      /** A random bar / PAR (RGB with zero steps, so base values get baked). */
      const makeFixture = (): Fixture => {
        const id = `fx-${++nextId}`;
        const p = { x: 0.1 + 0.8 * rand(), y: 0.1 + 0.8 * rand(), rotation: 0 };
        const f = rand() < 0.5
          ? bar(id, nextAddress, p, 2 + Math.floor(rand() * 4), 0.3, ['RED', 'GREEN', 'BLUE'], h => ({ RED: at(40 * h), GREEN: FULL() }))
          : par(id, nextAddress, p, ['DIMMER', 'RED', 'GREEN', 'BLUE'], { DIMMER: chaser([255, 90], beats(0.5), beats(0.25)), RED: at(Math.floor(rand() * 256)) });
        nextAddress += f.channels.length + 1;
        return f;
      };
      const rig = Array.from({ length: 10 }, () => makeFixture());
      store.applyProjectSnapshot(serializeProject(rig, [], { RED: 0, GREEN: 0, BLUE: 0, DIMMER: 0 }, []));
      await settle();

      const flat = () => store.flatFixtures as unknown as Fixture[];
      const groups = () => {
        const out: FixtureGroup[] = [];
        const walk = (nodes: readonly SceneNode[]) => {
          for (const n of nodes) if (n instanceof FixtureGroup) { out.push(n); walk(n.children); }
        };
        walk(store.sceneNodes as SceneNode[]);
        return out;
      };
      let effectCounter = 0;
      const randomEffect = (): Effect => {
        const ids = Array.from(new Set([String(pick(flat()).id), String(pick(flat()).id)]));
        const e = fx(`e-${++effectCounter}`, 'color', ids, { motion: [seg('travel', { origin: { x: 0.1, y: 0.5 }, target: { x: 0.9, y: 0.5 } })], motionTiming: timing(1 + Math.floor(rand() * 4)) });
        if (rand() < 0.5) {
          e.gradients = [{ stepIndex: 0, from: { x: 0.1, y: 0.1 }, to: { x: 0.9, y: 0.9 }, fixtureIds: ids,
            stops: [{ pos: 0, values: { RED: 255, GREEN: 0 } }, { pos: 1, values: { RED: 0, GREEN: 255 } }] }];
        }
        return e;
      };

      type Step = [string, () => void | Promise<void>];
      const steps: Step[] = [
        ['move (drag, hinted)', () => {
          const f = pick(flat());
          f.fixturePosition.x = rand();
          store.triggerCanvasSync([f]);
        }],
        ['move (command)', () => {
          const f = pick(flat());
          history.execute(new MoveFixtureCommand(flat(), [{ id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y }], [{ id: f.id, x: rand(), y: rand() }]));
        }],
        ['tilt (unhinted flush)', () => {
          pick(flat()).tiltX = Math.round(rand() * 90);
          store.flushEngineOutput();
        }],
        ['rotate (command)', () => {
          const f = pick(flat());
          history.execute(new RotateFixtureCommand(flat(), [{ id: f.id, rotation: f.rotation }], [{ id: f.id, rotation: Math.round(rand() * 360) }]));
        }],
        ['values (command)', () => {
          const f = pick(flat());
          const map = new Map();
          f.channels.forEach((ch, channelIndex) => {
            const before = createSnapshot(ch);
            map.set({ fixture: f, channelIndex }, { before, after: { ...before, colorValue: '#00ff00', chaserConfig: { ...before.chaserConfig!, stepValues: [Math.floor(rand() * 256)] } } });
          });
          history.execute(new SetChannelValuesCommand(map, 'Values'));
        }],
        ['values (wheel tick, hinted, generator)', () => {
          const fs = [pick(flat()), pick(flat())];
          for (const f of fs) f.channels[0]!.chaserConfig.stepValues[0] = Math.floor(rand() * 256);
          // A one-shot iterable: both consumers must see it.
          store.markChannelsDirty((function* () { yield* fs; })());
        }],
        ['values (unhinted)', () => {
          pick(flat()).channels[0]!.chaserConfig.stepValues = [0];
          store.markChannelsDirty();
        }],
        ['range (direct, hinted flush)', () => {
          const f = pick(flat());
          const ch = pick(f.channels);
          ch.rangeMin = Math.floor(rand() * 50);
          store.flushEngineOutput([f]);
        }],
        // Rig builders make bare objects: a real `Fixture` as the UI would add.
        ['add (command)', () => { history.execute(new AddFixturesCommand(store.sceneNodes as SceneNode[], [deserializeFixture(serializeFixture(makeFixture()))])); }],
        ['delete (command)', () => {
          if (flat().length > 4) history.execute(new DeleteNodesCommand(store.sceneNodes as SceneNode[], [pick(flat())]));
        }],
        ['repatch (command)', () => {
          const f = pick(flat());
          history.execute(new UpdateDmxCommand(f, f.startAddress, 1 + Math.floor(rand() * 600)));
        }],
        ['rename fixture (command)', () => { history.execute(new RenameNodeCommand(pick(flat()), `Name ${Math.floor(rand() * 1000)}`)); }],
        ['rename fixture in a composite', () => {
          const f = pick(flat());
          const move = new MoveFixtureCommand(flat(), [{ id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y }], [{ id: f.id, x: rand(), y: rand() }]);
          history.execute(new CompositeCommand([move, new RenameNodeCommand(pick(flat()), `C ${Math.floor(rand() * 1000)}`)], 'Edit'));
        }],
        ['group (command)', () => {
          const roots = (store.sceneNodes as SceneNode[]).filter(n => !(n instanceof FixtureGroup));
          if (roots.length < 3) return;
          const picked = Array.from(new Set([pick(roots), pick(roots)]));
          history.execute(new GroupNodesCommand(store.sceneNodes as SceneNode[], picked, new FixtureGroup(`g-${++nextId}`, 'Group')));
        }],
        ['ungroup (command)', () => {
          const gs = groups();
          if (gs.length > 0) history.execute(new UngroupNodesCommand(store.sceneNodes as SceneNode[], pick(gs)));
        }],
        ['link (command)', () => {
          const gs = groups();
          if (gs.length === 0) return;
          const group = pick(gs);
          const members = new Set(collectFixtures([group]));
          const outside = flat().filter(f => !members.has(f) && !group.links.includes(f));
          if (outside.length > 0) history.execute(new AddLinksCommand(group, [pick(outside)]));
        }],
        ['reorder (tree only)', () => {
          const nodes = [...(store.sceneNodes as SceneNode[])];
          const [node] = nodes.splice(Math.floor(rand() * nodes.length), 1);
          nodes.splice(Math.floor(rand() * (nodes.length + 1)), 0, node!);
          store.sceneNodes = nodes as never;
          store.flushEngineOutput([]);
        }],
        ['effects (cycles / gradients rewrite chasers)', () => {
          const list = store.effects.filter(() => rand() < 0.6);
          if (rand() < 0.8) list.push(randomEffect());
          store.setEffects(list);
        }],
        ['base value (baked into unprogrammed channels)', () => {
          store.globalBases = { ...store.globalBases, BLUE: Math.floor(rand() * 256) } as never;
        }],
        ['undo', () => { if (history.canUndo.value) history.undo(); }],
        ['redo', () => { if (history.canRedo.value) history.redo(); }],
        ['doc round trip (apply own capture)', () => {
          store.applyProjectDoc(store.captureProjectDoc());
        }],
      ];

      /** Incremental capture vs fresh serialization of the live model. */
      const check = async (label: string) => {
        // Half of the checks go through the sliced prewarm first.
        if (rand() < 0.5) while (!store.prewarmProjectDoc(performance.now() + 1)) { /* slices */ }
        const doc: SnapshotDoc = store.captureProjectDoc();
        const fixtures = collectFixtures(store.sceneNodes as SceneNode[]);
        const texts: string[] = [];
        forEachFragment(doc.nodes, f => texts.push(f.json));
        expect(texts.length, `${label}: fixture count`).toBe(fixtures.length);
        fixtures.forEach((f, i) => {
          expect(texts[i], `${label}: fragment of ${String(f.id)} is stale`).toBe(fixtureJson(f));
        });
        expect(snapshotFromDoc(doc).sceneNodes, `${label}: scene`).toEqual(freshScene(store.sceneNodes as SceneNode[]));
        // A fresh store-independent doc of the same model hashes the same.
        const { docFromSnapshot } = await import('./snapshot-doc');
        const fresh = docFromSnapshot(snapshotFromDoc(doc));
        expect(await docContentHash(doc), `${label}: hash`).toBe(await docContentHash(fresh));
      };

      await check('initial');
      const done: string[] = [];
      for (let i = 0; i < 70; i++) {
        const [name, run] = pick(steps);
        done.push(name);
        await run();
        await settle();
        await check(`step ${i} (${name}; before: ${done.slice(-5, -1).join(', ')})`);
      }
    }, 120_000);
  }
});
