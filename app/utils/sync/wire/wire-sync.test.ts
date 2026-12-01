import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryProjectStore } from '~/utils/persistence/project-store';
import { reportNetworkSuccess } from '~/utils/sync/connectivity';
import { makeState } from '~/utils/sync/merge/adapters/test-state';
import { loadProject } from '~/utils/sync/remote-api';
import { SyncEngine, type RemoteInsert } from '~/utils/sync/sync-engine';
import { SyncPosition } from '~/utils/sync/sync-position';
import { randomBaseProject, randomChange, type ChangeSide, type Rand } from '~/utils/sync/sync-rebase-random-changes';
import { appendRow, docOf, FakePort, makeDeps } from '~/utils/sync/sync-test-kit';
import { FakeSyncServer, type ServerRow } from '~/utils/sync/sync-test-server';
import { isCompressedPayload } from './change-codec';

/**
 * Two clients exchanging changes through the server with the wire codec:
 * the receiver (pull, load-project tail, realtime) gets exactly the changes
 * the former plain push delivered, in the same order, so both clients end
 * in the same state as before.
 */

const PID = 'p-wire';

/** Seeded PRNG (mulberry32). */
function rng(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random changes, channel edits sometimes enlarged so they are compressed. */
function randomChanges(seed: number, count: number): Array<{ type: string; payload: unknown }> {
  const rand = rng(seed);
  const base = randomBaseProject(rand);
  const side: ChangeSide = { prefix: 'p', counter: 0, hot: [] };
  return Array.from({ length: count }, () => {
    const c = randomChange(rand, base, side);
    if ((c.type === 'SetChannelValues' || c.type === 'SetChannelRange') && rand() < 0.6) {
      const changes = (c.payload as { changes: unknown[] }).changes;
      return { type: c.type, payload: { changes: Array.from({ length: 120 }, (_, i) => JSON.parse(JSON.stringify(changes[i % changes.length]))) } };
    }
    return { type: c.type, payload: c.payload };
  });
}

/** Engine of a fresh client on `server`. */
function client(server: FakeSyncServer) {
  const store = new InMemoryProjectStore();
  const port = new FakePort(makeState());
  const engine = new SyncEngine(makeDeps(server, store, port, PID), {
    base: { snapshot: docOf(makeState()), position: SyncPosition.at(0) },
    live: SyncPosition.at(0),
    backlog: false,
  });
  return { store, port, engine };
}

/** What a receiver replayed, as comparable text. */
const replayed = (port: FakePort) => JSON.stringify(port.replayed.map(r => [r.type, r.payload]));

/** Server row → realtime insert (`use-collaboration.ts`). */
const toInsert = (row: ServerRow, payload: unknown = row.payload): RemoteInsert => ({
  sequenceNumber: row.sequence_number, changeId: row.change_id, userId: row.user_id, commandType: row.command_type, payload,
});

let engines: SyncEngine[] = [];
beforeEach(() => { reportNetworkSuccess(); engines = []; });
afterEach(() => { for (const e of engines) e.stop(); });

describe('wire codec between clients', () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`seed ${seed}: pull, load tail and realtime deliver the old payloads`, async () => {
      const changes = randomChanges(seed, 30);

      // Reference: the old client pushed plain payloads.
      const oldServer = new FakeSyncServer();
      for (const c of changes) oldServer.insert(PID, c.type, c.payload, { userId: 'author' });
      const oldReceiver = client(oldServer);
      engines.push(oldReceiver.engine);
      await oldReceiver.engine.requestSync();

      // New: the author pushes its outbox through the codec.
      const server = new FakeSyncServer();
      server.userId = 'author';
      const author = client(server);
      engines.push(author.engine);
      for (const [i, c] of changes.entries()) await appendRow(author.store, PID, `c-${seed}-${i}`, c.type, c.payload);
      await author.engine.requestSync();
      expect(server.rows).toHaveLength(changes.length);
      expect(server.rows.some(r => isCompressedPayload(r.payload))).toBe(true);
      server.userId = 'reader';

      const puller = client(server);
      engines.push(puller.engine);
      await puller.engine.requestSync();
      expect(replayed(puller.port)).toBe(replayed(oldReceiver.port));

      // load-project tail (first open) decodes the same way.
      const loaded = await loadProject(server.client, PID);
      expect(loaded.ok && JSON.stringify(loaded.data.tail.map(c => [c.commandType, c.payload]))).toBe(replayed(oldReceiver.port));

      // Realtime: rows arrive one by one in their stored (wire) form.
      const live = client(server);
      engines.push(live.engine);
      for (const row of server.rows) live.engine.handleRemoteInsert(toInsert(row));
      expect(replayed(live.port)).toBe(replayed(oldReceiver.port));
    });
  }

  it('a realtime row without its payload (truncated event) is left to a pull, in server order', async () => {
    const server = new FakeSyncServer();
    const rows = [1, 2, 3, 4].map(bpm => server.insert(PID, 'engine.bpm', { bpm: 100 + bpm }));
    const live = client(server);
    engines.push(live.engine);
    live.engine.handleRemoteInsert(toInsert(rows[0]!));
    // Row 2 lost its payload; row 3 arrives before the pull: both wait for it.
    live.engine.handleRemoteInsert(toInsert(rows[1]!, undefined));
    live.engine.handleRemoteInsert(toInsert(rows[2]!));
    await live.engine.requestSync();
    // Back to normal after the pull.
    live.engine.handleRemoteInsert(toInsert(rows[3]!));
    expect(live.port.replaysOf('engine.bpm').map(r => (r.payload as { bpm: number }).bpm)).toEqual([101, 102, 103, 104]);
  });
});
