/**
 * Drag & drop of scene nodes (fixtures / groups) started in the fixture
 * sidebar. Shared as a store so both drop surfaces see the same drag:
 *
 * - sidebar rows (`FixtureSidebarNode`): before / after / inside a row,
 * - the 2D canvas (`FixtureEditor`): any fixture of a group is a drop zone for
 *   that group, and the group the drop would land in is highlighted there.
 *
 * `FixtureSidebar` configures the scene root, selection and the commit
 * callback (which runs a `MoveNodesCommand` through history).
 *
 * Holding Alt while dropping fixtures into a group *links* them instead of
 * moving them (linked membership, see `FixtureGroup.links`): they keep their
 * primary group and appear in the target group as link rows.
 */
import { defineStore } from 'pinia';
import { computed, shallowRef } from 'vue';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import type { Fixture } from '~/utils/engine/core/fixture';
import {
  DRAG_MIME,
  isNoopMove,
  positionInRow,
  resolveMove,
  topLevelSelected,
  type DropPosition,
  type DropTarget,
  type ResolvedMove,
} from '~/components/engine/composables/use-scene-tree-dnd';

/** Scene access + commit callback, supplied by the sidebar. */
export interface SceneDragConfig {
  rootNodes: () => SceneNode[];
  selectedIds: () => Set<string | number>;
  onMove: (move: ResolvedMove) => void;
  /** Alt+drop of fixtures into a group: link instead of move. */
  onLink?: (group: FixtureGroup, fixtures: Fixture[]) => void;
}

/** Fixtures of a drag that can be linked into `group` (null when the drop can't be a link). */
function linkableFixtures(nodes: SceneNode[], group: FixtureGroup | null): Fixture[] | null {
  if (!group || nodes.some(n => n instanceof FixtureGroup)) return null;
  return nodes as Fixture[];
}

export const useSceneDragStore = defineStore('scene-drag', () => {
  let config: SceneDragConfig | null = null;

  /** Nodes being dragged (empty when no drag is running). */
  const dragged = shallowRef<SceneNode[]>([]);
  /** Where the drop would currently land. */
  const target = shallowRef<DropTarget | null>(null);

  const isDragging = computed(() => dragged.value.length > 0);
  /** The dragged nodes as a set, built once per drag for every `resolveMove` of it. */
  const draggedSet = computed(() => new Set(dragged.value));
  /** True while Alt is held over a group the dragged fixtures can be linked into. */
  const linkMode = shallowRef(false);

  /** Resolved move for the current target (null = invalid / no target). */
  const pendingMove = computed(() => {
    const t = target.value;
    if (!t || !config || dragged.value.length === 0) return null;
    return resolveMove(config.rootNodes(), dragged.value, t, draggedSet.value);
  });

  /** Group the pending drop lands in (null for the scene root or no drop). */
  const dropGroup = computed<FixtureGroup | null>(() => pendingMove.value?.parent ?? null);

  /** Resolved move for an arbitrary target (dragover runs before `target` updates). */
  function pendingMoveFor(next: DropTarget): ResolvedMove | null {
    return config ? resolveMove(config.rootNodes(), dragged.value, next, draggedSet.value) : null;
  }

  /** Called by the sidebar on setup. */
  function configure(next: SceneDragConfig) {
    config = next;
  }

  function setTarget(next: DropTarget | null) {
    const cur = target.value;
    // Skip identical targets — dragover fires continuously.
    if (cur?.node === next?.node && cur?.position === next?.position) return;
    target.value = next;
  }

  function onDragStart(e: DragEvent, node: SceneNode) {
    if (!config) return;
    const ids = config.selectedIds();
    dragged.value = ids.has(node.id) ? topLevelSelected(config.rootNodes(), ids) : [node];
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'linkMove';
      e.dataTransfer.setData(DRAG_MIME, JSON.stringify(dragged.value.map(n => n.id)));
    }
  }

  /** Accepts the drag over the current element when `next` is a valid drop. */
  function accept(e: DragEvent, next: DropTarget | null) {
    if (!config || dragged.value.length === 0) return;
    if (!next || !resolveMove(config.rootNodes(), dragged.value, next, draggedSet.value)) {
      setTarget(null);
      return;
    }
    e.preventDefault();
    linkMode.value = e.altKey && !!linkableFixtures(dragged.value, pendingMoveFor(next)?.parent ?? null);
    if (e.dataTransfer) e.dataTransfer.dropEffect = linkMode.value ? 'link' : 'move';
    setTarget(next);
  }

  /** Sidebar row: before / after / inside depending on the pointer's height in the row. */
  function onDragOverRow(e: DragEvent, node: SceneNode, expanded: boolean) {
    // Rows are nested in the root drop zone — keep it from overriding the row target.
    e.stopPropagation();
    accept(e, { node, position: positionInRow(e, node, expanded) });
  }

  /** Empty sidebar space: append to the scene root. */
  function onDragOverRoot(e: DragEvent) {
    accept(e, { node: null, position: 'inside' });
  }

  /** Canvas: the hovered fixture's group (or nothing) is the drop target. */
  function onDragOverGroup(e: DragEvent, group: FixtureGroup | null) {
    accept(e, group ? { node: group, position: 'inside' } : null);
  }

  /** Clears the target once the pointer leaves a whole drop surface. */
  function onDragLeave(e: DragEvent) {
    const surface = e.currentTarget as HTMLElement | null;
    if (surface && e.relatedTarget instanceof Node && surface.contains(e.relatedTarget)) return;
    setTarget(null);
  }

  /** Commits the pending move; returns the target it was dropped on (or null). */
  function onDrop(e: DragEvent): DropTarget | null {
    e.preventDefault();
    e.stopPropagation();
    const move = pendingMove.value;
    const dropTarget = target.value;
    const toLink = e.altKey && move ? linkableFixtures(move.nodes, move.parent) : null;
    if (toLink && move?.parent && config?.onLink) config.onLink(move.parent, toLink);
    else if (move && config && !isNoopMove(config.rootNodes(), move)) config.onMove(move);
    onDragEnd();
    return move ? dropTarget : null;
  }

  function onDragEnd() {
    dragged.value = [];
    target.value = null;
    linkMode.value = false;
  }

  /** Before / after indicator for a sidebar row (null when not targeted). */
  function dropPositionFor(node: SceneNode): DropPosition | null {
    return target.value?.node === node ? target.value.position : null;
  }

  return {
    dragged,
    target,
    isDragging,
    linkMode,
    dropGroup,
    configure,
    onDragStart,
    onDragOverRow,
    onDragOverRoot,
    onDragOverGroup,
    onDragLeave,
    onDrop,
    onDragEnd,
    dropPositionFor,
  };
});
