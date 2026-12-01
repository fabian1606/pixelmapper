import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { captureLinks, pruneRedundantLinks, restoreLinks, type LinkSnapshot } from '~/utils/engine/scene-tree';
import { type SerializableCommand, registerCommand } from './serializable-command';
import {
  insertAscending,
  positionsInContainers,
  removeFromContainers,
  type InsertMode,
} from '~/utils/engine/scene-tree-batch';

/** Original location of a moved node, recorded on execute for undo. */
interface RestorePoint {
  node: SceneNode;
  parent: FixtureGroup | null;
  index: number;
}

/** Removes a node from wherever it currently sits (group or scene root). */
function detach(rootNodes: SceneNode[], node: SceneNode) {
  if (node.parent) {
    node.parent.removeChild(node);
    return;
  }
  const idx = rootNodes.indexOf(node);
  if (idx !== -1) rootNodes.splice(idx, 1);
}

/**
 * `attach` semantics: insert into `parent` (or the scene root) at an index
 * clamped to [0, length], groups via `insertChildAt`.
 */
const ATTACH: InsertMode = { insertChildAt: true, clampRoot: true, clampGroup: true, clampZero: true };

/**
 * Removes every node from wherever it currently sits (the per-node `detach`
 * loop), in bulk when the nodes are distinct — then each node's list at the
 * start is the list it is removed from, independent of the others.
 */
function detachAll(rootNodes: SceneNode[], nodes: readonly SceneNode[]) {
  if (new Set(nodes).size !== nodes.length) {
    for (const node of nodes) detach(rootNodes, node);
    return;
  }
  removeFromContainers(rootNodes, nodes.map(node => ({ node, parent: node.parent })));
}

/** True when `node` is `ancestor` itself or nested somewhere inside it. */
export function isSelfOrDescendant(node: SceneNode | null, ancestor: SceneNode): boolean {
  for (let n: SceneNode | null = node; n; n = n.parent) {
    if (n === ancestor) return true;
  }
  return false;
}

/**
 * Moves scene nodes (fixtures or groups) to a new parent + index in the scene
 * tree — the sidebar's drag & drop (e.g. dropping a fixture onto a group).
 *
 * `targetIndex` is the insertion index in the target sibling list *after* the
 * moved nodes have been taken out of it, so callers don't have to correct for
 * nodes moved within the same list. Nodes keep the order they were passed in.
 */
export class MoveNodesCommand implements SerializableCommand {
  /**
   * No fixture's engine fields (placement, patch, channels) change: the
   * engine store's sync only re-checks the fixture list (see `touchedFixturesOf`).
   */
  touchedFixtures(): [] {
    return [];
  }

  readonly commandType = 'MoveNodes';
  description = 'Move Items';

  private restorePoints: RestorePoint[] = [];
  private linkSnapshot: LinkSnapshot = [];

  constructor(
    private rootNodes: SceneNode[],
    private nodes: SceneNode[],
    private targetParent: FixtureGroup | null,
    private targetIndex: number,
  ) {
    // A group can never be moved into itself or one of its descendants.
    this.nodes = nodes.filter(n => !isSelfOrDescendant(targetParent, n));
  }

  toPayload() {
    return {
      nodeIds: this.nodes.map(n => n.id),
      parentId: this.targetParent?.id ?? null,
      index: this.targetIndex,
    };
  }

  execute() {
    this.linkSnapshot = captureLinks(this.rootNodes);
    // 1. Record original locations before anything is removed (one pass per
    //    sibling list, same result as an `indexOf` per node).
    const placed = this.nodes.map(node => ({ node, parent: node.parent }));
    const indexes = positionsInContainers(this.rootNodes, placed);
    this.restorePoints = placed.map((p, i) => ({ ...p, index: indexes[i]! }));

    // 2. Take all nodes out, then insert them as one contiguous block.
    detachAll(this.rootNodes, this.nodes);
    insertAscending(
      this.rootNodes,
      this.nodes.map((node, i) => ({ node, parent: this.targetParent, index: this.targetIndex + i })),
      ATTACH,
    );
    // 3. A fixture now living in (or below) a group it was linked into drops that link.
    pruneRedundantLinks(this.nodes);
  }

  undo() {
    detachAll(this.rootNodes, this.nodes);
    // Ascending index order rebuilds each original sibling list correctly.
    const sorted = [...this.restorePoints].sort((a, b) => a.index - b.index);
    insertAscending(this.rootNodes, sorted, ATTACH);
    restoreLinks(this.linkSnapshot);
  }
}

registerCommand('MoveNodes', (payload, ctx) => {
  const ids: (string | number)[] = payload.nodeIds ?? [];
  const wanted = new Set(ids);
  const found = new Map<string | number, SceneNode>();
  let parent: FixtureGroup | null = null;
  // Single walk collects the moved nodes and the target group.
  function walk(list: SceneNode[]) {
    for (const n of list) {
      if (wanted.has(n.id)) found.set(n.id, n);
      if (n instanceof FixtureGroup) {
        if (n.id === payload.parentId) parent = n;
        walk(n.children);
      }
    }
  }
  walk(ctx.sceneNodes);
  const nodes = ids.map(id => found.get(id)).filter((n): n is SceneNode => !!n);
  if (payload.parentId != null && !parent) {
    return { description: 'MoveNodes (missing target)', execute() {}, undo() {} };
  }
  return new MoveNodesCommand(ctx.sceneNodes, nodes, parent, payload.index ?? 0);
});
