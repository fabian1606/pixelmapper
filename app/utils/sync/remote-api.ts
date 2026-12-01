import type { ProjectSnapshot } from '~/utils/engine/serialize';
import { invokeRemote, type RemoteClient } from '~/utils/sync/remote-api-invoke';
import { SERVER_SNAPSHOT_MAX_BYTES } from '~/utils/sync/snapshot-doc/server-body';
import { snapshotWireBody } from '~/utils/sync/wire/snapshot-codec';
import { decodeChangePayload } from '~/utils/sync/wire/change-codec';
import type {
  CreateProjectInput,
  CreateProjectResult,
  LoadProjectResult,
  PullChangesInput,
  PullChangesResult,
  PushAck,
  PushChangeInput,
  RemoteChange,
  RemoteError,
  RemoteProject,
  RemoteProjectHead,
  RemoteResult,
  RemoteRole,
  SaveSnapshotInput,
  SnapshotMeta,
} from '~/utils/sync/remote-api-types';

/**
 * Typed wrapper around the sync edge functions (ADR 0004, WP-SERVER).
 *
 * Every function takes the Supabase client (anything with `functions.invoke`),
 * never throws, and returns a `RemoteResult` whose error kind distinguishes
 * network failures (`network`, retry with backoff) from HTTP/auth errors.
 */

export type { RemoteClient } from '~/utils/sync/remote-api-invoke';
export type * from '~/utils/sync/remote-api-types';

// ── Changes ──────────────────────────────────────────────────────────────────

/** Changes with `sequence_number > afterSequence`, ascending, one page. */
export function pullChanges(client: RemoteClient, input: PullChangesInput): Promise<RemoteResult<PullChangesResult>> {
  return invokeRemote(client, 'pull-changes', { ...input }, (data) => {
    const d = asRecord(data);
    const changes = parseChanges(d?.changes);
    if (!d || !changes) return null;
    return {
      changes,
      hasMore: d.hasMore === true,
      nextAfterSequence: num(d.nextAfterSequence, input.afterSequence),
      latestSequence: num(d.latestSequence, 0),
      snapshotSequence: num(d.snapshotSequence, 0),
    };
  });
}

/**
 * Pushes changes (idempotent by `changeId`). Acks are in request order; an ack
 * with `sequenceNumber: null` was not confirmed and must stay in the outbox.
 */
export function pushChanges(
  client: RemoteClient,
  projectId: string,
  changes: PushChangeInput[],
): Promise<RemoteResult<PushAck[]>> {
  return invokeRemote(client, 'push-change', { projectId, changes }, (data) => {
    const d = asRecord(data);
    if (!d || !Array.isArray(d.sequenceNumbers)) return null;
    const seqs = d.sequenceNumbers as unknown[];
    const ids = Array.isArray(d.changeIds) ? d.changeIds as unknown[] : [];
    return changes.map((c, i): PushAck => {
      // The server echoes change ids in request order; a mismatch means "not confirmed".
      // (Postgres returns UUIDs lower-case.)
      const id = ids[i];
      const confirmed = ids.length === 0 || (typeof id === 'string' && id.toLowerCase() === c.changeId.toLowerCase());
      const seq = seqs[i];
      return { changeId: c.changeId, sequenceNumber: confirmed && typeof seq === 'number' ? seq : null };
    });
  });
}

// ── Projects ─────────────────────────────────────────────────────────────────

/** Error result of a snapshot the server cannot take (see `server-body.ts`). */
function tooLarge(bytes: number): { ok: false; error: RemoteError } {
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(0)} MB`;
  return {
    ok: false,
    error: {
      kind: 'too-large',
      status: null,
      message: `Project snapshot too large for the server (${mb(bytes)}, limit ${mb(SERVER_SNAPSHOT_MAX_BYTES)})`,
      retryable: false,
    },
  };
}

/** Creates (or idempotently returns) a project, optionally with an initial snapshot. */
export async function createProject(client: RemoteClient, input: CreateProjectInput): Promise<RemoteResult<CreateProjectResult>> {
  const { snapshot, ...fields } = input;
  let body: Record<string, unknown> | { json: string } = fields;
  if (snapshot) {
    // Plain JSON when it fits, else compact (`wire/snapshot-codec.ts`).
    const built = await snapshotWireBody(fields, snapshot);
    if (built.json === null) return tooLarge(built.bytes);
    body = { json: built.json };
  }
  return invokeRemote(client, 'create-project', body, (data) => {
    const d = asRecord(data);
    const project = parseProject(d);
    if (!d || !project) return null;
    return {
      project,
      // Old deployments do not send `created`; they always create.
      created: d.created !== false,
      snapshot: parseSnapshotMeta(d.snapshot),
    };
  });
}

/** All projects the user can access (own + shared) with sync heads (D13). */
export function listProjectsForSync(client: RemoteClient): Promise<RemoteResult<RemoteProjectHead[]>> {
  return invokeRemote(client, 'list-projects-sync', {}, (data) => {
    const rows = asRecord(data)?.projects;
    if (!Array.isArray(rows)) return null;
    const heads: RemoteProjectHead[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const project = parseProject(r);
      if (!r || !project) return null;
      heads.push({
        ...project,
        role: parseRole(r.role),
        ownerId: typeof r.owner_id === 'string' ? r.owner_id : null,
        latestSequence: num(r.latest_sequence, 0),
        latestChangeAt: typeof r.latest_change_at === 'string' ? r.latest_change_at : null,
        latestSnapshotSequence: num(r.latest_snapshot_sequence, 0),
      });
    }
    return heads;
  });
}

// ── Snapshots ────────────────────────────────────────────────────────────────

/** Stores a snapshot at `sequenceNumber`, optionally labelled (D5). */
export async function saveSnapshot(client: RemoteClient, input: SaveSnapshotInput): Promise<RemoteResult<SnapshotMeta>> {
  const { snapshot, ...fields } = input;
  // Built from the doc's fragments, never as an object graph: plain JSON
  // when it fits the server limit, else compact (`wire/snapshot-codec.ts`).
  const built = await snapshotWireBody(fields, snapshot);
  if (built.json === null) return tooLarge(built.bytes);
  return invokeRemote(client, 'save-snapshot', { json: built.json }, data => parseSnapshotMeta(data));
}

/** Latest snapshot plus the change tail after it. */
export function loadProject(client: RemoteClient, projectId: string): Promise<RemoteResult<LoadProjectResult>> {
  return invokeRemote(client, 'load-project', { projectId }, (data) => {
    const d = asRecord(data);
    const fields = parseLoadFields(d);
    if (!d || !fields) return null;
    return { snapshot: (asRecord(d.snapshot) as ProjectSnapshot | null) ?? null, ...fields };
  });
}

/** Everything of a `load-project` body but the snapshot (null when malformed). */
export function parseLoadFields(d: Record<string, unknown> | null): Omit<LoadProjectResult, 'snapshot'> | null {
  const tail = parseChanges(d?.tail);
  if (!d || !tail) return null;
  const snapshotSequence = num(d.snapshotSequence, 0);
  const tailEnd = tail.length > 0 ? tail[tail.length - 1]!.sequenceNumber : snapshotSequence;
  const latestSequence = num(d.latestSequence, tailEnd);
  return { snapshotSequence, tail, latestSequence, tailTruncated: tailEnd < latestSequence };
}

// ── Parsing helpers ──────────────────────────────────────────────────────────

/** Object or null. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Number (PostgREST returns bigint as number) or the fallback. */
function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * The payload of a stored change: the wire form decoded (`wire/change-codec.ts`).
 * A corrupt compressed payload stays as stored: its replay then fails and is
 * logged like any other unreadable change, instead of failing the whole page.
 */
function readPayload(type: string, payload: unknown): unknown {
  try { return decodeChangePayload(type, payload); }
  catch (err) {
    console.warn(`[sync] unreadable "${type}" payload:`, err);
    return payload;
  }
}

/** snake_case change rows → `RemoteChange[]` (payloads decoded); null if not an array of rows. */
function parseChanges(value: unknown): RemoteChange[] | null {
  if (!Array.isArray(value)) return null;
  const out: RemoteChange[] = [];
  for (const row of value) {
    const r = asRecord(row);
    if (!r || typeof r.sequence_number !== 'number' || typeof r.command_type !== 'string') return null;
    out.push({
      sequenceNumber: r.sequence_number,
      changeId: typeof r.change_id === 'string' ? r.change_id : '',
      userId: typeof r.user_id === 'string' ? r.user_id : '',
      commandType: r.command_type,
      payload: readPayload(r.command_type, r.payload),
      createdAt: typeof r.created_at === 'string' ? r.created_at : '',
    });
  }
  return out;
}

/** `projects` row → `RemoteProject`; null without an id. */
function parseProject(r: Record<string, unknown> | null): RemoteProject | null {
  if (!r || typeof r.id !== 'string') return null;
  return {
    id: r.id,
    name: typeof r.name === 'string' ? r.name : '',
    description: typeof r.description === 'string' ? r.description : null,
    createdAt: typeof r.created_at === 'string' ? r.created_at : '',
    updatedAt: typeof r.updated_at === 'string' ? r.updated_at : '',
  };
}

/** Snapshot meta row → `SnapshotMeta`; null if absent/invalid. */
function parseSnapshotMeta(value: unknown): SnapshotMeta | null {
  const r = asRecord(value);
  if (!r || typeof r.id !== 'string') return null;
  return {
    id: r.id,
    sequenceNumber: num(r.sequence_number, 0),
    label: typeof r.label === 'string' ? r.label : null,
    createdAt: typeof r.created_at === 'string' ? r.created_at : '',
  };
}

/** Unknown roles degrade to the least privileged one. */
function parseRole(value: unknown): RemoteRole {
  return value === 'owner' || value === 'editor' ? value : 'viewer';
}
