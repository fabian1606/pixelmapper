import { flushOutboxWrites } from '~/utils/persistence/outbox-writer';
import { isOnline } from '~/utils/sync/connectivity';
import type { ProjectSession } from '~/utils/sync/project-session';

/**
 * Page-lifecycle persistence of an open project (ADR 0004 §3.1, D8, D9):
 * - `visibilitychange → hidden` and `beforeunload` write the outbox rows and
 *   the working snapshot (the durable record for the next open);
 * - `beforeunload` additionally sends a best-effort keepalive push of the
 *   in-memory queue (and a final server snapshot when nothing is queued), only
 *   for synced cloud sessions without backlog. Correctness never depends on
 *   these requests: the outbox is pushed by the next session's sync.
 */

export interface UnloadOptions {
  projectId: string;
  session: ProjectSession;
  /** Cached access token (keepalive needs it synchronously). */
  token(): string;
  /** `<supabase>/functions/v1` base URL. */
  functionsUrl: string;
  /** Unsent persist-queue entries. */
  queued(): Array<{ type: string; payload: unknown; changeId?: string }>;
  /** Engine state differs from the last server snapshot. */
  isDirty(): boolean;
  /**
   * `save-snapshot` request JSON `{ ...fields, snapshot }` of the live state,
   * or null when the snapshot does not fit a keepalive request (64 KB).
   */
  snapshotJson(fields: Record<string, unknown>): string | null;
  lastSequence(): number;
  /** Cancel snapshot timers before the page goes away. */
  beforeLeave(): void;
}

/** Fire-and-forget keepalive POST (64 KB body cap; failures only logged). */
function keepalive(url: string, token: string, body: unknown): void {
  fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    keepalive: true,
  }).catch(err => console.warn('[sync] keepalive request failed:', err));
}

/** Working-snapshot flush of the open project (set while handlers are installed). */
let openSessionFlush: (() => Promise<void>) | null = null;

/**
 * Write everything pending of the open project to IndexedDB: outbox rows,
 * then the working snapshot. Used by the desktop quit hook, which (unlike
 * `beforeunload`) can await it. Never rejects; failures are logged.
 */
export async function flushOpenSession(): Promise<void> {
  try { await flushOutboxWrites(); }
  catch (err) { console.warn('[sync] outbox flush before quit failed:', err); }
  try { await openSessionFlush?.(); }
  catch (err) { console.warn('[sync] working snapshot flush before quit failed:', err); }
}

/** Install the handlers; returns a disposer (project switch). */
export function installUnloadHandlers(opts: UnloadOptions): () => void {
  if (typeof window === 'undefined') return () => {};
  const { session } = opts;
  const flushSession = () => session.writer.flush();
  openSessionFlush = flushSession;

  const onHidden = () => {
    if (document.visibilityState !== 'hidden') return;
    void flushOutboxWrites();
    void session.writer.flush();
  };

  const onUnload = () => {
    opts.beforeLeave();
    void flushOutboxWrites();
    void session.writer.flush();
    const engine = session.engine;
    const token = opts.token();
    // Offline, unbound, closed, signed in as another account or with a
    // backlog (needs a rebase first): nothing is sent.
    if (!engine || !engine.canSync() || engine.hasBacklog() || !token || !isOnline.value) return;
    const pending = opts.queued();
    if (pending.length > 0) {
      keepalive(`${opts.functionsUrl}/push-change`, token, {
        projectId: opts.projectId,
        changes: pending.map(e => ({ commandType: e.type, payload: e.payload, changeId: e.changeId })),
      });
      // A snapshot now would carry a sequence number before these changes.
      return;
    }
    if (!opts.isDirty()) return;
    try {
      // A larger body is rejected by the browser anyway: it is not even built.
      const json = opts.snapshotJson({ projectId: opts.projectId, sequenceNumber: opts.lastSequence() });
      if (json !== null) keepalive(`${opts.functionsUrl}/save-snapshot`, token, json);
    }
    catch (err) {
      console.warn('[sync] unload snapshot failed:', err);
    }
  };

  document.addEventListener('visibilitychange', onHidden);
  window.addEventListener('beforeunload', onUnload);
  return () => {
    if (openSessionFlush === flushSession) openSessionFlush = null;
    document.removeEventListener('visibilitychange', onHidden);
    window.removeEventListener('beforeunload', onUnload);
  };
}
