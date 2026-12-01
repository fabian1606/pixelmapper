/**
 * Shared state of the fixture sidebar's windowed scene tree, created by
 * `FixtureSidebar` and injected by every row (`FixtureSidebarNode`,
 * `FixtureSidebarLinkRow`).
 *
 * Rows are mounted only in and near the viewport, so state that used to live
 * in each row instance lives here, keyed by node:
 *
 * - group expansion (on `FixtureGroup.expanded`, plus a version counter so the
 *   layout and the lists react),
 * - inline rename (editing flag + draft name),
 * - the "Show original" flash,
 * - the dragged-node set (O(1) per row instead of `dragged.includes`).
 *
 * Rows that must stay in the DOM although they are scrolled out are *pinned*:
 * rows being renamed, the focused row, the drag source (its `dragend` must
 * still fire) and the row of a pending programmatic scroll. A pinned row is
 * mounted at its exact position with spacers around it.
 */
import { computed, inject, provide, reactive, shallowRef, type ComputedRef, type InjectionKey, type ShallowRef } from 'vue';
import { FixtureGroup, type SceneNode } from '~/utils/engine/core/group';
import type { Fixture } from '~/utils/engine/core/fixture';
import {
  buildSceneLayout,
  windowEntries,
  windowIndices,
  type ListLayout,
  type SceneLayout,
  type TreeViewport,
  type WindowEntry,
} from './fixture-sidebar-layout';
import { SCENE_ROW_ATTR } from './composables/use-keep-row-visible';

/** Draft of an inline rename. */
export interface RenameState {
  /** Name in the input. */
  name: string;
  /** `Date.now()` when editing started (blur guard after a context menu). */
  start: number;
}

/** A row: a scene node's own row, or a link row (`fixture` linked into `group`). */
export type RowRef = SceneNode | { group: FixtureGroup; fixture: Fixture };

/** Delay before the rename input takes focus (lets a context menu close first). */
const RENAME_FOCUS_DELAY_MS = 50;
/** Duration of the "Show original" flash. */
const FLASH_MS = 900;

export interface SceneTree {
  /** Geometry of the visible tree. */
  layout: ComputedRef<SceneLayout>;
  /** Range of the tree to mount (units). */
  viewport: ShallowRef<TreeViewport>;
  /** Pinned item indices per list (null = root list), sorted. */
  pins: ComputedRef<Map<FixtureGroup | null, number[]>>;
  /** Rows being renamed. */
  editing: ShallowRef<Map<SceneNode, RenameState>>;
  /** Rows currently flashing ("Show original"). */
  flashing: ShallowRef<Set<SceneNode>>;
  /** Nodes being dragged. */
  draggedSet: ComputedRef<Set<SceneNode>>;
  /** Row that holds the keyboard focus. */
  focused: ShallowRef<RowRef | null>;
  /** Row a drag started from (kept mounted until the drag ends). */
  dragSource: ShallowRef<SceneNode | null>;
  /** Row of the latest programmatic scroll (kept mounted). */
  scrollTarget: ShallowRef<SceneNode | null>;
  /** Whether a group is expanded (reactive). */
  isExpanded(group: FixtureGroup): boolean;
  /** Expands / collapses a group. */
  setExpanded(group: FixtureGroup, open: boolean): void;
  /** Starts the inline rename of a row and focuses its input shortly after. */
  startEditing(node: SceneNode): void;
  /** Ends the inline rename of a row. */
  stopEditing(node: SceneNode): void;
  /** Flashes a row briefly. */
  flash(node: SceneNode): void;
  /** The row element of a node, if mounted. */
  rowElement(node: SceneNode): HTMLElement | null;
}

const SCENE_TREE: InjectionKey<SceneTree> = Symbol('scene-tree');

/** Options of `createSceneTree`. */
export interface SceneTreeOptions {
  /** Root nodes (read inside the layout computed). */
  nodes: () => readonly SceneNode[];
  /**
   * Read inside the layout computed so it rebuilds after structural edits.
   * Commands mutate the tree in place; the store's `flatFixtures` is a new
   * array after every `triggerRef(sceneNodes)`.
   */
  revision: () => unknown;
  /** Nodes being dragged (scene-drag store). */
  dragged: () => readonly SceneNode[];
  /** Scroll container (rows are looked up inside it). */
  container: () => HTMLElement | null;
  /** Initial viewport, before the container was measured. */
  initialViewport: TreeViewport;
}

/** CSS selector of a node's row. */
export function rowSelector(id: string | number): string {
  return `[${SCENE_ROW_ATTR}="${CSS.escape(String(id))}"]`;
}

/**
 * `preOrder` (rows in tree order) re-ordered so that every group follows
 * the rows below it: the mount order of the former per-row components
 * (children run `onMounted` before their parent), which F2 renames in.
 */
export function postOrder(preOrder: readonly SceneNode[]): SceneNode[] {
  const out: SceneNode[] = [];
  /** Open ancestors of the current row (innermost last). */
  const stack: SceneNode[] = [];
  /** True when `a` is an ancestor of `node`. */
  const isAncestor = (a: SceneNode, node: SceneNode): boolean => {
    for (let n = node.parent; n; n = n.parent) if (n === a) return true;
    return false;
  };
  for (const node of preOrder) {
    while (stack.length > 0 && !isAncestor(stack[stack.length - 1]!, node)) out.push(stack.pop()!);
    stack.push(node);
  }
  while (stack.length > 0) out.push(stack.pop()!);
  return out;
}

/** True when `node` still has a row: in the tree and all its ancestors expanded. */
export function hasRow(node: SceneNode, roots: readonly SceneNode[]): boolean {
  for (let n: SceneNode | null = node; n; n = n.parent) {
    const siblings: readonly SceneNode[] = n.parent ? n.parent.children : roots;
    if (!siblings.includes(n)) return false;
    if (n.parent && !n.parent.expanded) return false;
  }
  return true;
}

/**
 * Bumped on every expand / collapse through `setExpanded`
 * (`FixtureGroup.expanded` is not reactive). Module-wide, so code outside
 * the sidebar that depends on the visible rows (the editor's shift-range
 * order) can track it too.
 */
export const groupExpandVersion = shallowRef(0);

/** Creates the tree state and provides it to the rows. */
export function createSceneTree(opts: SceneTreeOptions): SceneTree {
  const expandVersion = groupExpandVersion;

  const layout = computed(() => {
    opts.revision();
    void expandVersion.value;
    return buildSceneLayout(opts.nodes());
  });

  const viewport = shallowRef<TreeViewport>(opts.initialViewport);
  const editing = shallowRef(new Map<SceneNode, RenameState>());
  const flashing = shallowRef(new Set<SceneNode>());
  const focused = shallowRef<RowRef | null>(null);
  const dragSource = shallowRef<SceneNode | null>(null);
  const scrollTarget = shallowRef<SceneNode | null>(null);
  const draggedSet = computed(() => new Set(opts.dragged()));

  // ── Pins ───────────────────────────────────────────
  const pins = computed(() => {
    const roots = opts.nodes();
    const { lists } = layout.value;
    const out = new Map<FixtureGroup | null, Set<number>>();
    const add = (list: FixtureGroup | null, index: number) => {
      if (index < 0) return;
      let set = out.get(list);
      if (!set) out.set(list, set = new Set());
      set.add(index);
    };
    /** Pins a node and every ancestor (their rows contain its row). */
    const pinNode = (node: SceneNode) => {
      for (let n: SceneNode | null = node; n; n = n.parent) {
        const parent = n.parent;
        if (parent && !lists.has(parent)) return;
        add(parent, (parent ? parent.children : roots).indexOf(n));
      }
    };
    const pinRow = (row: RowRef) => {
      if ('fixture' in row) {
        if (!lists.has(row.group)) return;
        const i = row.group.links.indexOf(row.fixture);
        if (i >= 0) add(row.group, row.group.children.length + i);
        pinNode(row.group);
      }
      else pinNode(row);
    };
    for (const node of editing.value.keys()) pinRow(node);
    if (focused.value) pinRow(focused.value);
    if (dragSource.value) pinRow(dragSource.value);
    if (scrollTarget.value) pinRow(scrollTarget.value);
    const sorted = new Map<FixtureGroup | null, number[]>();
    for (const [list, set] of out) sorted.set(list, [...set].sort((a, b) => a - b));
    return sorted;
  });

  // ── Expansion ──────────────────────────────────────
  function isExpanded(group: FixtureGroup): boolean {
    void expandVersion.value;
    return group.expanded;
  }

  function setExpanded(group: FixtureGroup, open: boolean) {
    if (group.expanded === open) return;
    group.expanded = open;
    expandVersion.value++;
  }

  // ── Rows in the DOM ────────────────────────────────
  function rowElement(node: SceneNode): HTMLElement | null {
    return opts.container()?.querySelector<HTMLElement>(rowSelector(node.id)) ?? null;
  }

  // ── Rename ─────────────────────────────────────────
  function startEditing(node: SceneNode) {
    const next = new Map(editing.value);
    next.set(node, reactive({ name: node.name, start: Date.now() }));
    editing.value = next;
    // Delay focus so a context menu has fully closed before we steal focus.
    // The row is pinned by then, so its input exists even if it was scrolled
    // out; focusing it scrolls it into view.
    setTimeout(() => {
      const input = rowElement(node)?.querySelector<HTMLInputElement>('input[data-scene-rename]');
      input?.focus();
      input?.select();
    }, RENAME_FOCUS_DELAY_MS);
  }

  function stopEditing(node: SceneNode) {
    if (!editing.value.has(node)) return;
    const next = new Map(editing.value);
    next.delete(node);
    editing.value = next;
  }

  // ── Flash ──────────────────────────────────────────
  const flashTimers = new Map<SceneNode, ReturnType<typeof setTimeout>>();

  function flash(node: SceneNode) {
    flashing.value = new Set(flashing.value).add(node);
    clearTimeout(flashTimers.get(node));
    flashTimers.set(node, setTimeout(() => {
      flashTimers.delete(node);
      const next = new Set(flashing.value);
      next.delete(node);
      flashing.value = next;
    }, FLASH_MS));
  }

  const tree: SceneTree = {
    layout, viewport, pins, editing, flashing, draggedSet, focused, dragSource, scrollTarget,
    isExpanded, setExpanded, startEditing, stopEditing, flash, rowElement,
  };
  provide(SCENE_TREE, tree);
  return tree;
}

/** The tree state provided by `FixtureSidebar`. */
export function useSceneTree(): SceneTree {
  const tree = inject(SCENE_TREE, null);
  if (!tree) throw new Error('[fixture-sidebar] rows must be rendered inside FixtureSidebar');
  return tree;
}

/** Result of `useListWindow`, memoised while the mounted indices stay the same. */
interface ListWindow {
  list: ListLayout | undefined;
  indices: number[];
  entries: WindowEntry[];
}

const EMPTY_WINDOW: ListWindow = { list: undefined, indices: [], entries: [] };

/** Same indices in the same order. */
function sameIndices(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Mounted entries (rows + spacers) of one list of the tree: the root list
 * (`owner` null) or a group's sub list. Recomputed on every scroll, but the
 * result object only changes when other rows have to be mounted.
 */
export function useListWindow(tree: SceneTree, owner: () => FixtureGroup | null, enabled: () => boolean = () => true): ComputedRef<WindowEntry[]> {
  const win = computed<ListWindow>((old) => {
    if (!enabled()) return EMPTY_WINDOW;
    const group = owner();
    const list = group ? tree.layout.value.lists.get(group) : tree.layout.value.root;
    if (!list) return EMPTY_WINDOW;
    const indices = windowIndices(list, tree.viewport.value, tree.pins.value.get(group));
    if (old && old.list === list && sameIndices(old.indices, indices)) return old;
    return { list, indices, entries: windowEntries(list, indices) };
  });
  return computed(() => win.value.entries);
}
