import type { ProjectSnapshot } from '~/utils/engine/serialize';
import { LoadBodyReader } from '~/utils/sync/snapshot-doc/load-stream';
import { SERVER_SNAPSHOT_MAX_BYTES, snapshotRequestJson, utf8Length, type SnapshotBody } from '~/utils/sync/snapshot-doc/server-body';
import { docFromSnapshot, snapshotFromDoc, type SnapshotDoc, type SnapshotHead } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { decodeSceneSegments, encodeSceneSegments } from './scene-segments';

/**
 * Snapshot bodies for the server (`save-snapshot`, `create-project`) and
 * their way back (`load-project`, `restore-snapshot`, `snapshot-details`).
 *
 * The server does NOT treat a snapshot as opaque: SQL reads `sceneNodes`
 * (version-history counts `snapshot_summary`, hover preview
 * `snapshot_preview_layout` / highlights, the public share page's patch
 * list). So a snapshot that fits the server limit as plain JSON is sent
 * exactly as before. Above it (where it was not saved at all) the snapshot
 * goes compact: the head stays plain JSON (presets, effects, live pages,
 * settings: still read by the version history), the scene travels as
 * compressed segments under `~pmz` instead of `sceneNodes`:
 *
 *   { ...head, "~pmz": ["<base64 raw deflate of a piece of the sceneNodes text>", …] }
 *
 * For those versions the server-side fixture counts, preview layout,
 * fixture highlights and share-page patch are empty. The client expands a
 * compact snapshot wherever it receives one.
 */

// ── Constants ────────────────────────────────────────────────────────────────

/** Head key of the compressed scene (instead of `sceneNodes`). */
export const COMPACT_SCENE_KEY = '~pmz';

/** Characters of decoded scene text fed to the reader at once. */
const FEED_CHARS = 1 << 18;

// ── Encode ───────────────────────────────────────────────────────────────────

/** A snapshot request body and whether it is compact. */
export interface SnapshotWireBody extends SnapshotBody {
  compact: boolean;
}

/** Size limits of a snapshot body (UTF-8 bytes). */
export interface SnapshotBodyLimits {
  /** Largest body the server takes (default `SERVER_SNAPSHOT_MAX_BYTES`). */
  maxBytes?: number;
  /** Largest plain snapshot; above it the compact form is sent (default `maxBytes`). */
  plainMaxBytes?: number;
}

/**
 * Request JSON `{ ...fields, snapshot }`: the plain snapshot JSON when it
 * fits, else the compact form; `json: null` when even that does not fit.
 */
export async function snapshotWireBody(
  fields: Record<string, unknown>,
  doc: SnapshotDoc,
  limits: SnapshotBodyLimits = {},
): Promise<SnapshotWireBody> {
  const maxBytes = limits.maxBytes ?? SERVER_SNAPSHOT_MAX_BYTES;
  const plain = snapshotRequestJson(fields, doc, Math.min(maxBytes, limits.plainMaxBytes ?? maxBytes));
  if (plain.json !== null) return { ...plain, compact: false };
  const segments = await encodeSceneSegments(doc.nodes);
  // `JSON.stringify({ ...head, [COMPACT_SCENE_KEY]: segments })` assembled
  // without one stringify of the ~20 MB segment list: base64 segments need
  // no escaping, so their JSON is `"<segment>"` and their UTF-8 length is
  // their length (the head is measured on its own).
  if (Object.hasOwn(doc.head, COMPACT_SCENE_KEY)) {
    // (Never for a live doc.) The key keeps its place in the head: plain stringify.
    const json = `{${JSON.stringify(fields).slice(1, -1)}${Object.keys(fields).length ? ',' : ''}"snapshot":${JSON.stringify({ ...doc.head, [COMPACT_SCENE_KEY]: segments })}}`;
    const bytes = utf8Length(json);
    return { json: bytes > maxBytes ? null : json, bytes, compact: true };
  }
  const headJson = JSON.stringify({ ...doc.head, [COMPACT_SCENE_KEY]: [] });
  const fieldsJson = JSON.stringify(fields);
  const prefix = (fieldsJson === '{}' ? '{"snapshot":' : `${fieldsJson.slice(0, -1)},"snapshot":`) + headJson.slice(0, -3) + '[';
  const suffix = ']}}';
  let bytes = utf8Length(prefix) + suffix.length + Math.max(0, segments.length - 1);
  for (const segment of segments) bytes += segment.length + 2;
  if (bytes > maxBytes) return { json: null, bytes, compact: true };
  const json = `${prefix}"${segments.join('","')}"${suffix}`;
  return { json, bytes, compact: true };
}

// ── Decode ───────────────────────────────────────────────────────────────────

/** True when a snapshot head (or plain snapshot) carries a compact scene. */
export function isCompactSnapshot(value: unknown): boolean {
  return !!value && typeof value === 'object' && Array.isArray((value as Record<string, unknown>)[COMPACT_SCENE_KEY]);
}

/**
 * The doc with its compact scene expanded (unchanged when it is not
 * compact). The scene text is parsed one top-level node at a time, as a
 * streamed `load-project` body: the full text never exists at once.
 */
export async function expandCompactDoc(doc: SnapshotDoc): Promise<SnapshotDoc> {
  if (!isCompactSnapshot(doc.head)) return doc;
  const { [COMPACT_SCENE_KEY]: segments, ...head } = doc.head as SnapshotHead & Record<string, unknown>;
  const reader = new LoadBodyReader();
  reader.push('{"snapshot":{"sceneNodes":');
  await decodeSceneSegments(segments as unknown[], (text) => {
    for (let i = 0; i < text.length; i += FEED_CHARS) reader.push(text.length <= FEED_CHARS ? text : text.slice(i, i + FEED_CHARS));
  });
  reader.push('}}');
  const nodes = reader.finish().doc?.nodes ?? [];
  return { head: head as SnapshotHead, nodes };
}

/** A plain snapshot with its compact scene expanded (unchanged when it is not compact). */
export async function expandCompactSnapshot(snapshot: ProjectSnapshot): Promise<ProjectSnapshot> {
  if (!isCompactSnapshot(snapshot)) return snapshot;
  return snapshotFromDoc(await expandCompactDoc(docFromSnapshot(snapshot)));
}
