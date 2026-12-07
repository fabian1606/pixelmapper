import { type Ref, type ComputedRef } from 'vue';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { useHistory } from './use-history';
import { GroupNodesCommand, UngroupNodesCommand } from '../commands/group-command';
import { DeleteNodesCommand } from '../commands/delete-node-command';
import { engineLayerDeleteHost } from '../commands/layer-delete';
import { MoveNodesCommand } from '../commands/move-nodes-command';
import { AddLinksCommand, MakePrimaryCommand, RemoveLinkCommand } from '../commands/link-commands';
import type { ResolvedMove } from './use-scene-tree-dnd';
import { MoveFixtureCommand, type FixturePositionSnapshot } from '../commands/move-fixture-command';
import { useCanvasViewStore } from '~/stores/canvas-view-store';
import { fixtureOrigin3 } from '~/utils/geometry/fixture-world-3d';
import { project, unproject } from '~/utils/views/view-faces';
import { faceMovesHeight } from './view-face-edit';
import { WORLD_WIDTH, WORLD_HEIGHT } from '~/utils/engine/constants';
import type { Fixture } from '~/utils/engine/core/fixture';
import { createAddFixturesCommand, selectionWithAdded } from '~/utils/engine/add-fixtures';
import { newPrefixedId } from '~/utils/ids';

export function useWorkspaceOperations(
  sceneNodes: Ref<SceneNode[]>,
  selectedIds: Ref<Set<string | number>>,
  flatFixtures: ComputedRef<Fixture[]>
) {
  const history = useHistory();
  const canvasView = useCanvasViewStore();

  /**
   * Adds fixtures from the add dialog through the shared add path (plan
   * M4.1): appended after the highest used address, cascaded from the
   * centre, one undo step, then added to the selection.
   */
  function handleAddOflFixtures(fixtures: Fixture[]) {
    const command = createAddFixturesCommand(sceneNodes.value, fixtures, flatFixtures.value);
    history.execute(command);
    selectedIds.value = selectionWithAdded(selectedIds.value, fixtures);
  }

  function handleGroup() {
    if (selectedIds.value.size === 0) return;

    const nodesToGroup: SceneNode[] = [];
    function findNodes(nodes: SceneNode[]) {
      for (const node of nodes) {
        if (selectedIds.value.has(node.id)) {
          nodesToGroup.push(node);
        } else if (node instanceof FixtureGroup) {
          findNodes(node.children);
        }
      }
    }
    findNodes(sceneNodes.value);

    if (nodesToGroup.length === 0) return;

    const newGroup = new FixtureGroup(newPrefixedId('group'), 'New Group'); // UUID (ADR 0004 D6)
    const command = new GroupNodesCommand(sceneNodes.value, nodesToGroup, newGroup);
    history.execute(command);
    selectedIds.value = new Set([newGroup.id]);
  }

  function handleUngroup(group: FixtureGroup) {
    // Children are read before the command empties the group.
    const childIds = group.children.map(c => c.id);
    const command = new UngroupNodesCommand(sceneNodes.value, group);
    history.execute(command);
    selectedIds.value = new Set(childIds);
  }

  // ── Linked membership ──────────────────────────────────

  /** Links fixtures into a group (sidebar Alt+drop) and selects the group. */
  function handleAddLinks(group: FixtureGroup, fixtures: Fixture[], index?: number) {
    if (fixtures.length === 0) return;
    history.execute(new AddLinksCommand(group, fixtures, index));
    selectedIds.value = new Set([group.id]);
  }

  /** "Remove from group" on a link row: drops the link, keeps the fixture. */
  function handleRemoveLink(group: FixtureGroup, fixture: Fixture) {
    history.execute(new RemoveLinkCommand(group, fixture));
    selectedIds.value = new Set(selectedIds.value);
  }

  /** "Make primary" on a link row: the linked group becomes the fixture's primary group. */
  function handleMakePrimary(group: FixtureGroup, fixture: Fixture) {
    history.execute(new MakePrimaryCommand(sceneNodes.value, fixture, group));
    selectedIds.value = new Set([fixture.id]);
  }

  function handleUngroupSelected() {
    const groupsToUngroup: FixtureGroup[] = [];
    function findGroups(nodes: SceneNode[]) {
      for (const node of nodes) {
        if (node instanceof FixtureGroup && selectedIds.value.has(node.id)) {
          groupsToUngroup.push(node);
        }
        if (node instanceof FixtureGroup) {
          findGroups(node.children);
        }
      }
    }
    findGroups(sceneNodes.value);
    for (const g of groupsToUngroup) {
      handleUngroup(g);
    }
  }

  /** Sidebar drag & drop: reparents/reorders nodes as one undo step and selects them. */
  function handleMoveNodes(move: ResolvedMove) {
    if (move.nodes.length === 0) return;
    history.execute(new MoveNodesCommand(sceneNodes.value, move.nodes, move.parent, move.index));
    // New Set also forces the sidebar tree (plain objects) to re-render.
    selectedIds.value = new Set(move.nodes.map(n => n.id));
  }

  function handleDeleteNodes(nodesToDelete: SceneNode[]) {
    if (nodesToDelete.length === 0) return;
    // The engine store's active layers: deleted fixtures leave their assignments.
    const command = new DeleteNodesCommand(sceneNodes.value, nodesToDelete, engineLayerDeleteHost());
    history.execute(command);

    // Clear selection
    selectedIds.value = new Set();
  }

  function handleAlign(type: 'distribute-x' | 'distribute-y' | 'center-x' | 'center-y' | 'smart-grid') {
    const targetFixtures = flatFixtures.value.filter(f => selectedIds.value.has(f.id));
    if (targetFixtures.length < 2) return;

    // Alignment runs on the canvas axes of the current face: `after` holds
    // projected (u, v) as x / y and is unprojected (depth kept) at the end.
    // In top this is the identity, so x / y align exactly as before.
    const face = canvasView.face;
    const withZ = faceMovesHeight(face);
    const count = targetFixtures.length;
    const before: FixturePositionSnapshot[] = targetFixtures.map(f => (withZ
      ? { id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y, z: f.positionZ }
      : { id: f.id, x: f.fixturePosition.x, y: f.fixturePosition.y }));
    const after = targetFixtures.map((f) => {
      const p = project(face, fixtureOrigin3(f));
      return { id: f.id, x: p.u, y: p.v };
    });

    // Pairwise min/max (same result as Math.min(...xs)); spreading 100k+
    // values into one call overflows the argument stack.
    const minX = after.reduce((m, f) => Math.min(m, f.x), Infinity);
    const maxX = after.reduce((m, f) => Math.max(m, f.x), -Infinity);
    const minY = after.reduce((m, f) => Math.min(m, f.y), Infinity);
    const maxY = after.reduce((m, f) => Math.max(m, f.y), -Infinity);

    switch (type) {
      case 'center-x':
      case 'center-y': {
        const avgX = (minX + maxX) / 2;
        const avgY = (minY + maxY) / 2;
        after.forEach(f => {
          if (type === 'center-x') f.x = avgX;
          if (type === 'center-y') f.y = avgY;
        });
        break;
      }
      case 'distribute-x':
      case 'distribute-y': {
        const isX = type === 'distribute-x';
        after.sort((a, b) => isX ? a.x - b.x : a.y - b.y);
        const min = isX ? minX : minY;
        const max = isX ? maxX : maxY;
        const step = count > 1 ? (max - min) / (count - 1) : 0;
        after.forEach((f, i) => {
          if (isX) f.x = min + step * i;
          else f.y = min + step * i;
        });
        break;
      }
      case 'smart-grid': {
        const sizeX = Math.max(0.001, maxX - minX);
        const sizeY = Math.max(0.001, maxY - minY);
        const aspect = sizeX / sizeY;
        const snap = (norm: number, max: number) => Math.round((norm * max) / 25) * 25 / max;
        
        const rows = Math.max(1, Math.round(Math.sqrt(count / aspect)));
        const cols = Math.ceil(count / rows);

        if (aspect >= 1) {
          after.sort((a, b) => a.y - b.y);
          for (let r = 0; r < rows; r++) {
            const start = r * cols;
            const end = Math.min(start + cols, count);
            const rowItems = after.slice(start, end).sort((a, b) => a.x - b.x);
            after.splice(start, rowItems.length, ...rowItems);
          }
        } else {
          after.sort((a, b) => a.x - b.x);
          for (let c = 0; c < cols; c++) {
            const start = c * rows;
            const end = Math.min(start + rows, count);
            const colItems = after.slice(start, end).sort((a, b) => a.y - b.y);
            after.splice(start, colItems.length, ...colItems);
          }
        }
        
        const startX = snap(minX, WORLD_WIDTH);
        const startY = snap(minY, WORLD_HEIGHT);
        const stepX = cols > 1 ? snap(sizeX / (cols - 1), WORLD_WIDTH) : 0;
        const stepY = rows > 1 ? snap(sizeY / (rows - 1), WORLD_HEIGHT) : 0;
        
        if (aspect >= 1) {
          after.forEach((f, index) => {
            const c = index % cols;
            const r = Math.floor(index / cols);
            f.x = startX + c * stepX;
            f.y = startY + r * stepY;
          });
        } else {
          after.forEach((f, index) => {
            const r = index % rows;
            const c = Math.floor(index / rows);
            f.x = startX + c * stepX;
            f.y = startY + r * stepY;
          });
        }
        break;
      }
    }

    // Back from the face's (u, v) to world positions; the floor clamps height.
    const byId = new Map(targetFixtures.map(f => [f.id, f]));
    const afterWorld: FixturePositionSnapshot[] = after.map((a) => {
      const f = byId.get(a.id)!;
      if (face === 'top') return { id: a.id, x: a.x, y: a.y };
      const p = unproject(face, a.x, a.y, fixtureOrigin3(f));
      return withZ ? { id: a.id, x: p.x, y: p.y, z: Math.max(0, p.z) } : { id: a.id, x: p.x, y: p.y };
    });
    const command = new MoveFixtureCommand(flatFixtures.value, before, afterWorld);
    history.execute(command);
  }

  return {
    handleAddOflFixtures,
    handleGroup,
    handleUngroup,
    handleUngroupSelected,
    handleDeleteNodes,
    handleMoveNodes,
    handleAddLinks,
    handleRemoveLink,
    handleMakePrimary,
    handleAlign,
  };
}
