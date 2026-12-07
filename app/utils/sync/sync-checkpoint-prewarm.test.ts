/**
 * Checkpoint captures after a sliced warm-up (1M channels: an unknown change
 * marks every fixture's save fragment stale; rebuilding them inside the
 * synchronous capture blocked the UI for seconds after every sync push).
 */
import { describe, expect, it, vi } from 'vitest';
import { InMemoryProjectStore } from '~/utils/persistence/project-store';
import type { EngineStatePortHost } from '~/utils/sync/engine-state-port';
import type { SyncState } from '~/utils/sync/sync-context';
import { SyncBlockedError, guardSyncDeps } from '~/utils/sync/sync-guard';
import { SyncPosition } from '~/utils/sync/sync-position';
import { checkpointBase } from '~/utils/sync/sync-push';
import { makeState } from '~/utils/sync/merge/adapters/test-state';
import { FakePort, makeDeps } from '~/utils/sync/sync-test-kit';
import { FakeSyncServer } from '~/utils/sync/sync-test-server';
import type { SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';

const PID = 'p-prewarm';

/** Port that records the order of warm-up and capture. */
class WarmPort extends FakePort {
  events: string[] = [];
  override capture(): SnapshotDoc {
    this.events.push('capture');
    return super.capture();
  }

  async prewarm(): Promise<void> {
    this.events.push('prewarm:start');
    await Promise.resolve();
    this.events.push('prewarm:end');
  }
}

/** Minimal sync state for a checkpoint. */
function state(): SyncState {
  return { base: null, live: SyncPosition.at(0) } as unknown as SyncState;
}

describe('checkpointBase warm-up', () => {
  it('rebuilds stale fragments before the synchronous capture', async () => {
    const port = new WarmPort(makeState());
    const deps = makeDeps(new FakeSyncServer(), new InMemoryProjectStore(), port, PID);
    const s = state();
    expect(await checkpointBase(deps, s)).toBe(true);
    expect(port.events).toEqual(['prewarm:start', 'prewarm:end', 'capture']);
    expect(s.base).not.toBeNull();
  });

  it('skips the warm-up (and the capture) while changes are pending', async () => {
    const port = new WarmPort(makeState());
    const deps = makeDeps(new FakeSyncServer(), new InMemoryProjectStore(), port, PID, { hasQueuedEntries: () => true });
    expect(await checkpointBase(deps, state())).toBe(false);
    expect(port.events).toEqual([]);
  });

  it('does not capture when a change was queued during the warm-up', async () => {
    let queued = false;
    const port = new WarmPort(makeState());
    port.prewarm = async () => { port.events.push('prewarm'); queued = true; };
    const deps = makeDeps(new FakeSyncServer(), new InMemoryProjectStore(), port, PID, { hasQueuedEntries: () => queued });
    expect(await checkpointBase(deps, state())).toBe(false);
    expect(port.events).toEqual(['prewarm']);
  });

  it('a stopped session refuses the warm-up like the capture', async () => {
    const port = new WarmPort(makeState());
    const deps = guardSyncDeps(makeDeps(new FakeSyncServer(), new InMemoryProjectStore(), port, PID), () => false);
    await expect(deps.port.prewarm!()).rejects.toBeInstanceOf(SyncBlockedError);
    expect(port.events).toEqual([]);
  });
});

describe('engine state port prewarm', () => {
  it('runs the host warm-up in yielding slices until it reports done', async () => {
    const deadlines: number[] = [];
    let ticks = 0;
    const host = {
      captureDoc: vi.fn(),
      applyDoc: vi.fn(),
      prewarmDoc: (deadline: number) => { deadlines.push(deadline); return ++ticks === 3; },
      noteChanged: vi.fn(),
      replayContext: vi.fn(),
      engineStore: {},
    } as unknown as EngineStatePortHost;
    // Loaded lazily after the engine store (module order of the app: the
    // live-op registry must exist before the ops register).
    await import('~/stores/engine-store');
    const { createEngineStatePort } = await import('~/utils/sync/engine-state-port');
    const port = createEngineStatePort(host);
    let settled = false;
    const done = port.prewarm!().then(() => { settled = true; });
    // The first slice runs synchronously; later slices only after a yield.
    expect(deadlines).toHaveLength(1);
    expect(settled).toBe(false);
    await done;
    expect(deadlines).toHaveLength(3);
    for (const d of deadlines) expect(d).toBeGreaterThan(0);
  }, 60_000); // the store import is slow on a loaded machine
});
