import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import { isSelfOrDescendant } from '../commands/move-nodes-command';

/**
 * Pure helpers for scene-tree drag & drop (sidebar rows + 2D canvas drop
 * zones). The drag state itself lives in `stores/scene-drag-store.ts`.
 */

/** MIME type set on the drag so the browser treats it as a real drag (Firefox needs data). */
export const DRAG_MIME = 'application/x-pixelmapper-nodes';

/** Where a dragged node lands relative to the row under the pointer. */
export type DropPosition = 'before' | 'after' | 'inside';

/** Current drop target; `node === null` means "append at the scene root". */
export interface DropTarget {
  node: SceneNode | null;
  position: DropPosition;
}

/** Resolved move: insertion index is relative to the list without the moved nodes. */
export interface ResolvedMove {
  nodes: SceneNode[];
  parent: FixtureGroup | null;
  index: number;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Selected nodes whose ancestors aren't selected too, in visual (DFS) order. */
export function topLevelSelected(root: SceneNode[], ids: Set<string | number>): SceneNode[] {
  const out: SceneNode[] = [];
  const walk = (list: SceneNode[]) => {
    for (const n of list) {
      if (ids.has(n.id)) out.push(n);
      else if (n instanceof FixtureGroup) walk(n.children);
    }
  };
  walk(root);
  return out;
}

/** Drop position from the pointer's vertical offset within the row. */
export function positionInRow(e: DragEvent, node: SceneNode, expanded: boolean): DropPosition {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const rel = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
  if (!(node instanceof FixtureGroup)) return rel < 0.5 ? 'before' : 'after';
  // Groups: top edge = before, middle = into the group. The bottom edge means
  // "after" only when collapsed — an open group's children follow directly below.
  if (rel < 0.25) return 'before';
  if (rel > 0.75 && !expanded) return 'after';
  return 'inside';
}

/** Turns a drop target into parent + index, or null when the drop is invalid. */
export function resolveMove(root: SceneNode[], nodes: SceneNode[], target: DropTarget): ResolvedMove | null {
  if (nodes.length === 0) return null;
  const moved = new Set(nodes);
  // Never drop onto/into a dragged node or anything nested inside one.
  if (target.node && nodes.some(n => isSelfOrDescendant(target.node, n))) return null;

  let parent: FixtureGroup | null;
  let index: number;
  if (!target.node) {
    parent = null;
    index = root.filter(n => !moved.has(n)).length;
  } else if (target.position === 'inside' && target.node instanceof FixtureGroup) {
    parent = target.node;
    index = parent.children.filter(n => !moved.has(n)).length;
  } else {
    parent = target.node.parent;
    const list = (parent ? parent.children : root).filter(n => !moved.has(n));
    index = list.indexOf(target.node) + (target.position === 'after' ? 1 : 0);
  }
  return { nodes, parent, index };
}

/** True when applying the move would leave the tree unchanged. */
export function isNoopMove(root: SceneNode[], move: ResolvedMove): boolean {
  if (!move.nodes.every(n => n.parent === move.parent)) return false;
  const current = move.parent ? move.parent.children : root;
  const moved = new Set(move.nodes);
  const next = current.filter(n => !moved.has(n));
  next.splice(move.index, 0, ...move.nodes);
  return next.every((n, i) => n === current[i]);
}
