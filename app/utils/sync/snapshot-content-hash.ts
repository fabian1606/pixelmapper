import { isPlainObject } from '~/utils/sync/merge/values';
import { canonicalStringify } from '~/utils/sync/snapshot-doc/canonical-json';
import { hash128 } from '~/utils/sync/snapshot-doc/fragment-hash';
import type { FixtureFragment } from '~/utils/sync/snapshot-doc/fixture-fragment';
import type { DocNode, SnapshotDoc } from '~/utils/sync/snapshot-doc/snapshot-doc';
import { SLICE_MS, yieldTask } from '~/utils/sync/snapshot-doc/yield-task';

/**
 * Content hash of a serialized project (`ProjectSnapshot` JSON), used to
 * skip server autosaves that would not change anything (WP-SERVER
 * "Snapshot retention" › no-change autosaves).
 *
 * Normalization = the server's `snapshot_content_normalize` (migration 013)
 * and what the version diff ignores (`version-diff/settings.ts`, `scene.ts`):
 *   - the top-level `clockEpoch` is dropped (rewritten on every save);
 *   - `expanded` is dropped from every group of the `sceneNodes` tree, at any
 *     depth (a group = `_type: 'group'` or a `children` array).
 * Everything else is content. The JSON is then serialized canonically
 * (object keys sorted, `undefined` dropped as in JSON.stringify) and hashed
 * with SHA-256.
 *
 * The JS hash is only compared with other JS hashes (the last snapshot this
 * session saved); its bytes are NOT meant to match the server's
 * `content_hash` (jsonb text formatting differs from JSON.stringify).
 *
 * Save path (1M channels): `docContentHash` hashes a `SnapshotDoc` as a hash
 * tree instead of one canonical string of the whole project (hundreds of MB,
 * near V8's string length limit): SHA-256 over the canonical head (without
 * `clockEpoch`) and the scene tree, in which every fixture contributes the
 * 128-bit hash of its canonical fragment and every group its canonical
 * fields without `expanded`; each node list is digested in blocks of 1024
 * nodes (128-bit hash of the blocks' tokens, memoized per fragment block, so
 * an edit re-digests only its block). Same normalized content ⇒ same hash; different
 * content ⇒ different hash (up to hash collisions). Its values differ from
 * `snapshotContentHash`'s; the two are never compared with each other.
 */

/** Removes `expanded` from the groups of a sceneNodes array (recursive, copy). */
function stripGroupUi(nodes: unknown): unknown {
  if (!Array.isArray(nodes)) return nodes;
  return nodes.map((node) => {
    if (!isPlainObject(node)) return node;
    const isGroup = node._type === 'group' || Array.isArray(node.children);
    if (!isGroup) return node;
    const { expanded: _expanded, ...rest } = node;
    return Array.isArray(rest.children) ? { ...rest, children: stripGroupUi(rest.children) } : rest;
  });
}

/** Snapshot without its volatile fields (input is not mutated). */
export function normalizeSnapshotContent(snapshot: unknown): unknown {
  if (!isPlainObject(snapshot)) return snapshot;
  const { clockEpoch: _clockEpoch, ...rest } = snapshot;
  return 'sceneNodes' in rest ? { ...rest, sceneNodes: stripGroupUi(rest.sceneNodes) } : rest;
}

/** Canonical JSON text: JSON.stringify semantics, keys sorted at every level. */
export function canonicalJson(value: unknown): string {
  return canonicalStringify(value);
}

/** Lower-case hex SHA-256 of a text. */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

/** Lower-case hex SHA-256 of the normalized, canonical snapshot (plain objects; small inputs). */
export async function snapshotContentHash(snapshot: unknown): Promise<string> {
  // JSON round trip first: plain data (no proxies, toJSON applied), as sent.
  const text = JSON.stringify(snapshot);
  const plain: unknown = text === undefined ? null : JSON.parse(text);
  return sha256Hex(canonicalJson(normalizeSnapshotContent(plain)));
}

// ── Hash tree of a SnapshotDoc ───────────────────────────────────────────────

/** Nodes per hashed block of a node list (position-based, so equal content gives equal blocks). */
const HASH_BLOCK = 1024;

/** Block digests of fragment-only blocks, keyed by the block's first fragment (verified by identity). */
const blockMemo = new WeakMap<FixtureFragment, { fragments: FixtureFragment[]; digest: string }>();

/** Time slices of a hash walk: yields to the event loop once a slice is used up. */
class HashSlicer {
  private sliceStart = performance.now();
  /** Yields when the current slice is over (call between blocks). */
  async tick(): Promise<void> {
    if (performance.now() - this.sliceStart < SLICE_MS) return;
    await yieldTask();
    this.sliceStart = performance.now();
  }
}

/** Token of one node (a fixture's hash, or a group's fields and children). */
async function nodeToken(node: DocNode, slicer: HashSlicer): Promise<string> {
  if (node.kind !== 'group') return `F${node.hash}`;
  // Group fields without `expanded` (UI state), children as nested tokens.
  const fields: Record<string, unknown> = { _type: 'group', id: node.id, name: node.name };
  if (node.links !== undefined) fields.links = node.links;
  return `G${canonicalStringify(fields)}(${await treeTokens(node.children, slicer)})`;
}

/**
 * Token text of a node list (see the file header): one digest per block of
 * `HASH_BLOCK` consecutive nodes. Blocks of fixtures only are memoized by
 * fragment identity, so hashing a doc after an edit re-digests the edited
 * blocks only (fragments are shared between docs). Yields between blocks
 * once a time slice is used up (the first hash of a session digests every block).
 */
async function treeTokens(nodes: readonly DocNode[], slicer: HashSlicer): Promise<string> {
  let out = '';
  for (let start = 0; start < nodes.length; start += HASH_BLOCK) {
    await slicer.tick();
    const end = Math.min(nodes.length, start + HASH_BLOCK);
    const first = nodes[start]!;
    let digest: string | null = null;
    if (first.kind !== 'group') {
      const hit = blockMemo.get(first);
      if (hit && hit.fragments.length === end - start) {
        let same = true;
        for (let i = start + 1; same && i < end; i++) same = hit.fragments[i - start] === nodes[i];
        if (same) digest = hit.digest;
      }
    }
    if (digest === null) {
      let text = '';
      let fragmentsOnly = true;
      for (let i = start; i < end; i++) {
        const node = nodes[i]!;
        if (node.kind === 'group') fragmentsOnly = false;
        text += node.kind === 'group' ? await nodeToken(node, slicer) : `F${node.hash}`;
      }
      digest = hash128(text);
      if (fragmentsOnly) blockMemo.set(first as FixtureFragment, { fragments: nodes.slice(start, end) as FixtureFragment[], digest });
    }
    out += `B${digest}`;
  }
  return out;
}

/** Content hash of a doc (hash tree; see the file header). */
export async function docContentHash(doc: SnapshotDoc): Promise<string> {
  const { clockEpoch: _clockEpoch, ...head } = doc.head;
  return sha256Hex(`${canonicalStringify(head)}\n${await treeTokens(doc.nodes, new HashSlicer())}`);
}

/**
 * Per-session memory of the last snapshot saved to the server. One instance
 * per open project session (created in `wirePersistence`), so a reload or a
 * project switch starts without a remembered hash and always saves once.
 */
export interface SnapshotSaveDedupe {
  /** Hash of `doc` and whether it equals the last saved one. */
  check(doc: SnapshotDoc): Promise<{ hash: string; unchanged: boolean }>;
  /** Records a successful save of content with `hash`. */
  saved(hash: string): void;
}

/** Creates an empty dedupe memory (nothing saved yet). */
export function createSnapshotSaveDedupe(): SnapshotSaveDedupe {
  let lastSaved: string | null = null;
  return {
    async check(doc) {
      try {
        const hash = await docContentHash(doc);
        return { hash, unchanged: hash === lastSaved };
      }
      catch (err) {
        // No WebCrypto (insecure context) or unserializable data: never skip.
        console.warn('[snapshot] content hash failed, saving anyway:', err);
        return { hash: '', unchanged: false };
      }
    },
    saved(hash) {
      // '' = hash unavailable: forget, so the next save is not skipped.
      lastSaved = hash || null;
    },
  };
}
