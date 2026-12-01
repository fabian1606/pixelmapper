import type { ProjectSnapshot, SerializedFixture, SerializedGroup, SerializedNode } from '~/utils/engine/serialize';
import { canonicalStringify } from './canonical-json';
import { makeFragment, type FixtureFragment } from './fixture-fragment';

/**
 * Snapshot document: the persisted project as per-fixture fragments.
 *
 * A `ProjectSnapshot` at 1M channels is ~400 MB of JSON; copying, hashing or
 * storing it per edit froze the app. A `SnapshotDoc` holds the same content
 * as
 * - `head`: every top-level field except `sceneNodes` (a plain JSON copy);
 * - `nodes`: the scene tree, groups as small plain records and every fixture
 *   as an immutable `FixtureFragment` (canonical JSON + 128-bit hash).
 *
 * Fragments are shared between documents (the live capture reuses the
 * fragment of every unchanged fixture), so base / working / rebase states
 * cost a tree of references, not a copy of the project. Documents are
 * immutable: never mutate a doc or anything reachable from it.
 *
 * `snapshotFromDoc(docFromSnapshot(s))` equals `s` as JSON content (object
 * key order is canonical in fragments); the server, export files and the
 * share page still receive the full `ProjectSnapshot` JSON (`docJsonParts`).
 */

// ── Types ────────────────────────────────────────────────────────────────────

/** A group of the scene tree (fields of `SerializedGroup`, children as doc nodes). */
export interface DocGroup {
  readonly kind: 'group';
  readonly id: string | number;
  readonly name: string;
  readonly expanded: boolean;
  /** Linked member ids; absent when empty (as `serializeNode`). */
  readonly links?: readonly (string | number)[];
  readonly children: readonly DocNode[];
}

/** A node of the doc's scene tree. */
export type DocNode = FixtureFragment | DocGroup;

/** Every top-level snapshot field except the scene tree. */
export type SnapshotHead = Omit<ProjectSnapshot, 'sceneNodes'>;

/** The persisted project (see the file header). */
export interface SnapshotDoc {
  readonly head: SnapshotHead;
  readonly nodes: readonly DocNode[];
}

// ── Conversion from / to ProjectSnapshot ─────────────────────────────────────

/** JSON copy of a value (plain data, no aliasing). */
function plainCopy<T>(value: T): T {
  const text = JSON.stringify(value);
  return (text === undefined ? undefined : JSON.parse(text)) as T;
}

/**
 * Doc node of a serialized node (fixtures become fragments). A group is a
 * node with `_type: 'group'` or a `children` array (the content hash's
 * rule; valid snapshots always carry `_type`).
 */
export function docNodeOf(node: SerializedNode): DocNode {
  if (node?._type === 'group' || Array.isArray((node as { children?: unknown }).children)) {
    const g = node as SerializedGroup;
    return {
      kind: 'group',
      id: g.id,
      name: g.name,
      expanded: g.expanded,
      ...(g.links !== undefined ? { links: plainCopy(g.links) } : {}),
      children: (g.children ?? []).map(docNodeOf),
    };
  }
  const f = node as SerializedFixture;
  return makeFragment(f.id, canonicalStringify(f));
}

/** Doc of a plain (or live-serialized) project snapshot. */
export function docFromSnapshot(snapshot: ProjectSnapshot): SnapshotDoc {
  const { sceneNodes, ...head } = snapshot;
  return { head: plainCopy(head), nodes: (sceneNodes ?? []).map(docNodeOf) };
}

/** Memo of parsed fragments (fragment → plain `SerializedFixture`), read-only use. */
export type ParseMemo = WeakMap<FixtureFragment, SerializedFixture>;

/** Serialized node of a doc node; fixtures are parsed (memoized when `memo` is given). */
function serializedNodeOf(node: DocNode, memo?: ParseMemo): SerializedNode {
  if (node.kind === 'group') {
    return {
      _type: 'group',
      id: node.id,
      name: node.name,
      expanded: node.expanded,
      children: node.children.map(c => serializedNodeOf(c, memo)),
      ...(node.links !== undefined ? { links: [...node.links] } : {}),
    };
  }
  if (!memo) return JSON.parse(node.json) as SerializedFixture;
  let parsed = memo.get(node);
  if (!parsed) {
    parsed = JSON.parse(node.json) as SerializedFixture;
    memo.set(node, parsed);
  }
  return parsed;
}

/**
 * Plain `ProjectSnapshot` of a doc (fresh objects; with `memo`, fixture
 * objects are shared between calls and must be treated as read-only).
 */
export function snapshotFromDoc(doc: SnapshotDoc, memo?: ParseMemo): ProjectSnapshot {
  return { ...plainCopy(doc.head), sceneNodes: doc.nodes.map(n => serializedNodeOf(n, memo)) } as ProjectSnapshot;
}

/**
 * Read-only `ProjectSnapshot` view whose `sceneNodes` are materialized on
 * first access (fixtures parsed once per fragment through `memo`). Used as
 * rebase adapter state: most adapters never read the scene of most states.
 */
export function lazySnapshotView(doc: SnapshotDoc, memo: ParseMemo): ProjectSnapshot {
  const view = plainCopy(doc.head) as ProjectSnapshot;
  let nodes: SerializedNode[] | null = null;
  Object.defineProperty(view, 'sceneNodes', {
    enumerable: true,
    configurable: true,
    get: () => (nodes ??= doc.nodes.map(n => serializedNodeOf(n, memo))),
  });
  return view;
}

// ── Walks ────────────────────────────────────────────────────────────────────

/** Calls `visit` for every fixture fragment in pre-order. */
export function forEachFragment(nodes: readonly DocNode[], visit: (f: FixtureFragment) => void): void {
  for (const node of nodes) {
    if (node.kind === 'group') forEachFragment(node.children, visit);
    else visit(node);
  }
}

/** Number of fixtures and groups of a doc. */
export function docCounts(doc: SnapshotDoc): { fixtures: number; groups: number } {
  let fixtures = 0;
  let groups = 0;
  const walk = (nodes: readonly DocNode[]) => {
    for (const n of nodes) {
      if (n.kind === 'group') {
        groups++;
        walk(n.children);
      }
      else fixtures++;
    }
  };
  walk(doc.nodes);
  return { fixtures, groups };
}

// ── JSON text (server, export) ───────────────────────────────────────────────

/** JSON text parts of a group (children recursively); appended to `out`. */
function pushNodeParts(node: DocNode, out: string[]): void {
  if (node.kind !== 'group') {
    out.push(node.json);
    return;
  }
  // Same fields as `serializeNode` (children first is irrelevant for JSON content).
  const fields: Record<string, unknown> = { _type: 'group', id: node.id, name: node.name, expanded: node.expanded };
  if (node.links !== undefined) fields.links = node.links;
  const open = JSON.stringify(fields);
  out.push(`${open.slice(0, -1)},"children":[`);
  node.children.forEach((child, i) => {
    if (i > 0) out.push(',');
    pushNodeParts(child, out);
  });
  out.push(']}');
}

/**
 * The full `ProjectSnapshot` JSON as text parts (join them, or wrap them in
 * a `Blob`, which never builds one giant string). `JSON.parse(parts.join(''))`
 * equals `snapshotFromDoc(doc)`.
 */
export function docJsonParts(doc: SnapshotDoc): string[] {
  const out: string[] = [];
  const head = JSON.stringify(doc.head);
  out.push(head === '{}' ? '{"sceneNodes":[' : `${head.slice(0, -1)},"sceneNodes":[`);
  doc.nodes.forEach((node, i) => {
    if (i > 0) out.push(',');
    pushNodeParts(node, out);
  });
  out.push(']}');
  return out;
}
