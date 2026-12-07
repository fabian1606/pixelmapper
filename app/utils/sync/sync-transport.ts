import type { OutboxEntry } from '~/utils/persistence/project-store';
import {
  pullChanges,
  pushChanges,
  type PushAck,
  type PushChangeInput,
  type RemoteChange,
  type RemoteClient,
  type RemoteError,
  type RemoteResult,
} from '~/utils/sync/remote-api';
import { COMPRESSED_KEY, encodeChangePayload, isCompressedPayload } from '~/utils/sync/wire/change-codec';

/**
 * Paged pull and chunked push on top of `remote-api.ts` (ADR 0004 §3.2).
 * Both never throw and report errors as `RemoteError`.
 */

// ── Constants ────────────────────────────────────────────────────────────────

/** Page size of a pull request (server max 1000). */
export const PULL_PAGE_SIZE = 500;
/** Safety cap on pages per pull (500k changes): beyond that, try again later. */
export const PULL_MAX_PAGES = 1000;
/** Changes per push request. */
export const PUSH_CHUNK_SIZE = 200;
/**
 * Payload characters (wire form) per push request: a request is closed once
 * it holds this much, so a burst of large edits is not one huge body. A
 * single larger change still goes alone.
 */
export const PUSH_CHUNK_CHARS = 4 * 1024 * 1024;

// ── Pull ─────────────────────────────────────────────────────────────────────

/** All changes after a sequence, collected over every page. */
export interface PullAllResult {
  changes: RemoteChange[];
  /** Cursor after the last page. */
  nextAfterSequence: number;
  latestSequence: number;
  snapshotSequence: number;
}

/** Pull every page of changes after `afterSequence` (ascending, deduped by id). */
export async function pullAll(client: RemoteClient, projectId: string, afterSequence: number): Promise<RemoteResult<PullAllResult>> {
  const changes: RemoteChange[] = [];
  const ids = new Set<string>();
  let after = afterSequence;
  let latestSequence = 0;
  let snapshotSequence = 0;
  for (let page = 0; page < PULL_MAX_PAGES; page++) {
    const res = await pullChanges(client, { projectId, afterSequence: after, limit: PULL_PAGE_SIZE });
    if (!res.ok) return res;
    for (const c of res.data.changes) {
      // A page boundary can repeat a row when sequences commit out of order.
      if (c.changeId && ids.has(c.changeId)) continue;
      if (c.changeId) ids.add(c.changeId);
      changes.push(c);
    }
    latestSequence = res.data.latestSequence;
    snapshotSequence = res.data.snapshotSequence;
    // Guard against a server that never advances the cursor.
    const next = res.data.nextAfterSequence;
    const advanced = next > after;
    after = Math.max(after, next);
    if (!res.data.hasMore || !advanced) break;
  }
  changes.sort((a, b) => a.sequenceNumber - b.sequenceNumber);
  return { ok: true, data: { changes, nextAfterSequence: after, latestSequence, snapshotSequence } };
}

// ── Push ─────────────────────────────────────────────────────────────────────

/** Result of pushing outbox rows: acks so far and the first error, if any. */
export interface PushRowsResult {
  acks: PushAck[];
  error: RemoteError | null;
}

/** Wire-form changes of `rows` in requests of ≤ PUSH_CHUNK_SIZE rows / ≈ PUSH_CHUNK_CHARS. */
function* pushChunks(rows: OutboxEntry[]): Generator<PushChangeInput[]> {
  let chunk: PushChangeInput[] = [];
  let chars = 0;
  for (const r of rows) {
    // Encoded one row at a time: only the current request's wire forms are alive.
    const payload = encodeChangePayload(r.type, r.payload);
    const size = wireChars(payload);
    if (chunk.length > 0 && (chunk.length >= PUSH_CHUNK_SIZE || chars + size > PUSH_CHUNK_CHARS)) {
      yield chunk;
      chunk = [];
      chars = 0;
    }
    chunk.push({ changeId: r.id, commandType: r.type, payload });
    chars += size;
  }
  if (chunk.length > 0) yield chunk;
}

/** Characters of a wire payload (compressed: its base64 text; plain: an estimate from its JSON). */
function wireChars(payload: unknown): number {
  if (isCompressedPayload(payload)) return payload[COMPRESSED_KEY].length;
  // Plain payloads are below MIN_COMPRESS_CHARS or incompressible: stringify is cheap enough.
  try { return JSON.stringify(payload)?.length ?? 0; }
  catch { return PUSH_CHUNK_CHARS; }
}

/**
 * Push rows in order, chunk by chunk, payloads in their wire form
 * (`wire/change-codec.ts`). Stops at the first failing chunk so the server
 * never receives a later change before an earlier one.
 */
export async function pushRows(client: RemoteClient, projectId: string, rows: OutboxEntry[]): Promise<PushRowsResult> {
  const acks: PushAck[] = [];
  for (const chunk of pushChunks(rows)) {
    const res = await pushChanges(client, projectId, chunk);
    if (!res.ok) return { acks, error: res.error };
    acks.push(...res.data);
    // An unconfirmed change blocks later ones (keep server order = local order).
    if (res.data.some(a => a.sequenceNumber == null)) break;
  }
  return { acks, error: null };
}
