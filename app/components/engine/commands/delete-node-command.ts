import type { Command } from '../composables/use-history';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { Fixture } from '~/utils/engine/core/fixture';
import { type SerializableCommand, registerCommand } from './serializable-command';
import { deserializeFixture, type SerializedNode } from '~/utils/engine/serialize';
import {
  captureLinks,
  clearGroupLinks,
  collectFixtures,
  collectGroups,
  restoreLinks,
  unlinkFixtures,
  type LinkSnapshot,
} from '~/utils/engine/scene-tree';

interface RestorePoint {
  node: SceneNode;
  parent: FixtureGroup | null;
  index: number;
}

/**
 * Undo/redo-capable command that removes one or more SceneNodes (Fixtures or FixtureGroups)
 * from the scene tree. Remembers the original parent + index for each so they can be 
 * restored precisely on undo.
 */
export class DeleteNodesCommand implements SerializableCommand {
  readonly commandType = 'DeleteNodes';
  description = 'Delete Items';

  private restorePoints: RestorePoint[] = [];
  private linkSnapshot: LinkSnapshot = [];

  constructor(
    private rootNodes: SceneNode[],
    private nodesToDelete: SceneNode[]
  ) { }

  toPayload() {
    // Payload carries node IDs so the delete can be replayed (the snapshot
    // taken before execute is used to restore on undo during live sessions).
    return { nodeIds: this.nodesToDelete.map(n => n.id) };
  }

  execute() {
    this.linkSnapshot = captureLinks(this.rootNodes);
    // 1. Record original locations BEFORE any removal to ensure indices are correct
    this.restorePoints = this.nodesToDelete.map(node => {
      const parent = node.parent;
      const index = parent ? parent.children.indexOf(node) : this.rootNodes.indexOf(node);
      return { node, parent, index };
    });

    // 2. Remove nodes from current locations
    // We sort by index descending if they share a parent to avoid indexing issues,
    // but our group.removeChild handles it by reference, and splice for root is also safe
    // as long as we don't rely on the indices during the removal loop.
    for (const { node, parent } of this.restorePoints) {
      if (parent) {
        parent.removeChild(node);
      } else {
        const idx = this.rootNodes.indexOf(node);
        if (idx !== -1) this.rootNodes.splice(idx, 1);
      }
    }

    // 3. Links: deleted fixtures leave every group they were linked into,
    //    deleted groups drop their links (the snapshot brings both back).
    unlinkFixtures(collectFixtures(this.nodesToDelete));
    clearGroupLinks(collectGroups(this.nodesToDelete));
  }

  undo() {
    // 3. Restore nodes to original positions.
    // Important: restore in the original order or sort by index to reconstruct array properly.
    const sortedPoints = [...this.restorePoints].sort((a, b) => a.index - b.index);

    for (const pt of sortedPoints) {
      if (pt.parent) {
        pt.parent.insertChildAt(pt.node, pt.index);
      } else {
        const safeIndex = Math.min(pt.index, this.rootNodes.length);
        this.rootNodes.splice(safeIndex, 0, pt.node);
        pt.node.parent = null;
      }
    }
    restoreLinks(this.linkSnapshot);
  }
}

registerCommand('DeleteNodes', (payload, ctx) => {
  function findNodes(ids: (string | number)[], nodes: SceneNode[]): SceneNode[] {
    const found: SceneNode[] = [];
    function walk(list: SceneNode[]) {
      for (const n of list) {
        if (ids.includes(n.id)) found.push(n);
        if (n instanceof FixtureGroup) walk(n.children);
      }
    }
    walk(nodes);
    return found;
  }
  const nodes = findNodes(payload.nodeIds, ctx.sceneNodes);
  return new DeleteNodesCommand(ctx.sceneNodes, nodes);
});
