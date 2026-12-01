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
import { insertAscending, positionsInContainers, removeFromContainers } from '~/utils/engine/scene-tree-batch';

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
  /**
   * No fixture's engine fields (placement, patch, channels) change: the
   * engine store's sync only re-checks the fixture list (see `touchedFixturesOf`).
   */
  touchedFixtures(): [] {
    return [];
  }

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
    //    (one pass per sibling list, same result as an `indexOf` per node).
    const placed = this.nodesToDelete.map(node => ({ node, parent: node.parent }));
    const indexes = positionsInContainers(this.rootNodes, placed);
    this.restorePoints = placed.map((p, i) => ({ ...p, index: indexes[i]! }));

    // 2. Remove nodes from their recorded locations (bulk, one pass per list).
    removeFromContainers(this.rootNodes, this.restorePoints);

    // 3. Links: deleted fixtures leave every group they were linked into,
    //    deleted groups drop their links (the snapshot brings both back).
    unlinkFixtures(collectFixtures(this.nodesToDelete));
    clearGroupLinks(collectGroups(this.nodesToDelete));
  }

  undo() {
    // 3. Restore nodes to original positions.
    // Important: restore in the original order or sort by index to reconstruct array properly.
    const sortedPoints = [...this.restorePoints].sort((a, b) => a.index - b.index);
    // Group: `insertChildAt(node, index)`; root: `splice(min(index, length))`.
    insertAscending(this.rootNodes, sortedPoints, { insertChildAt: true, clampRoot: true, clampGroup: false, clampZero: false });
    restoreLinks(this.linkSnapshot);
  }
}

registerCommand('DeleteNodes', (payload, ctx) => {
  function findNodes(ids: (string | number)[], nodes: SceneNode[]): SceneNode[] {
    const found: SceneNode[] = [];
    const wanted = new Set(ids);
    function walk(list: SceneNode[]) {
      for (const n of list) {
        if (wanted.has(n.id)) found.push(n);
        if (n instanceof FixtureGroup) walk(n.children);
      }
    }
    walk(nodes);
    return found;
  }
  const nodes = findNodes(payload.nodeIds, ctx.sceneNodes);
  return new DeleteNodesCommand(ctx.sceneNodes, nodes);
});
