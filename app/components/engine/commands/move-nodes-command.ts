import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { captureLinks, pruneRedundantLinks, restoreLinks, type LinkSnapshot } from '~/utils/engine/scene-tree';
import { type SerializableCommand, registerCommand } from './serializable-command';

/** Original location of a moved node, recorded on execute for undo. */
interface RestorePoint {
  node: SceneNode;
  parent: FixtureGroup | null;
  index: number;
}

/** Sibling list a node lives in: its parent's children or the scene root. */
function siblingsOf(rootNodes: SceneNode[], parent: FixtureGroup | null): SceneNode[] {
  return parent ? parent.children : rootNodes;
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

/** Inserts a node into `parent` (or the scene root) at a clamped index. */
function attach(rootNodes: SceneNode[], node: SceneNode, parent: FixtureGroup | null, index: number) {
  const list = siblingsOf(rootNodes, parent);
  const safeIndex = Math.max(0, Math.min(index, list.length));
  if (parent) {
    parent.insertChildAt(node, safeIndex);
  } else {
    rootNodes.splice(safeIndex, 0, node);
    node.parent = null;
  }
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
    // 1. Record original locations before anything is removed.
    this.restorePoints = this.nodes.map(node => ({
      node,
      parent: node.parent,
      index: siblingsOf(this.rootNodes, node.parent).indexOf(node),
    }));

    // 2. Take all nodes out, then insert them as one contiguous block.
    for (const node of this.nodes) detach(this.rootNodes, node);
    this.nodes.forEach((node, i) => attach(this.rootNodes, node, this.targetParent, this.targetIndex + i));
    // 3. A fixture now living in (or below) a group it was linked into drops that link.
    pruneRedundantLinks(this.nodes);
  }

  undo() {
    for (const node of this.nodes) detach(this.rootNodes, node);
    // Ascending index order rebuilds each original sibling list correctly.
    const sorted = [...this.restorePoints].sort((a, b) => a.index - b.index);
    for (const pt of sorted) attach(this.rootNodes, pt.node, pt.parent, pt.index);
    restoreLinks(this.linkSnapshot);
  }
}

registerCommand('MoveNodes', (payload, ctx) => {
  const ids: (string | number)[] = payload.nodeIds ?? [];
  const found = new Map<string | number, SceneNode>();
  let parent: FixtureGroup | null = null;
  // Single walk collects the moved nodes and the target group.
  function walk(list: SceneNode[]) {
    for (const n of list) {
      if (ids.includes(n.id)) found.set(n.id, n);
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
