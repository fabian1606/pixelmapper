/**
 * Feature set of the fixture canvas (`FixtureEditor`): one component for
 * the editor and for embedded views (dialogs, extension host view
 * `sceneCanvas`). The caller passes what the canvas may do; the canvas
 * offers only that — no handles, gestures or side effects of the rest.
 *
 * The editor uses `EDITOR_CANVAS_FEATURES` (everything). An embedded view
 * starts from `VIEW_CANVAS_FEATURES` (look only: zoom/pan, own renderer)
 * and switches on what it needs.
 */

/** What the fixture canvas offers. */
export interface CanvasFeatures {
  /**
   * Who draws: `worker` — the editor canvas, transferred to the engine
   * worker (one per app); `local` — an own WebGL context on the main thread
   * (any number of embedded views).
   */
  renderer: 'worker' | 'local';
  /**
   * Selection by click: `multi` (modifier-click, marquee, Shift line/range
   * select), `single` (one fixture, nothing else), `none` (no selection
   * gestures; the selection prop is only shown).
   */
  selection: 'multi' | 'single' | 'none';
  /** Drag selected fixtures to move them (with alignment guides). */
  move: boolean;
  /** Rotate through the rotation zone at a fixture's edge. */
  rotate: boolean;
  /** Swap handles (switch positions) on a multi-selection. */
  swap: boolean;
  /** Kind fixture handles: drag, edit mode, delete by right-click / Delete. */
  kindHandles: boolean;
  /** Drop zones for drags from the scene sidebar. */
  sceneDrop: boolean;
  /** Effect editor overlay and assign-mode outlines. */
  effectOverlay: boolean;
  /** Live collaboration: cursors, remote selections, follow, broadcasts. */
  collaboration: boolean;
  /** Publish the hovered fixture to the scene sidebar. */
  hoverSync: boolean;
  /** Keep one camera per view face in the canvas view store (the editor's camera). */
  persistCamera: boolean;
  /** Fixture names: `zoom` — only when zoomed in (editor); `always` — at every zoom level. */
  labels: 'zoom' | 'always';
}

/** The editor: everything. */
export const EDITOR_CANVAS_FEATURES: Readonly<CanvasFeatures> = Object.freeze({
  renderer: 'worker',
  selection: 'multi',
  move: true,
  rotate: true,
  swap: true,
  kindHandles: true,
  sceneDrop: true,
  effectOverlay: true,
  collaboration: true,
  hoverSync: true,
  persistCamera: true,
  labels: 'zoom',
});

/** An embedded view: look only (zoom/pan), own renderer. */
export const VIEW_CANVAS_FEATURES: Readonly<CanvasFeatures> = Object.freeze({
  renderer: 'local',
  selection: 'none',
  move: false,
  rotate: false,
  swap: false,
  kindHandles: false,
  sceneDrop: false,
  effectOverlay: false,
  collaboration: false,
  hoverSync: false,
  persistCamera: false,
  labels: 'zoom',
});

/** Features of a canvas: `base` with the caller's overrides. */
export function resolveCanvasFeatures(overrides: Partial<CanvasFeatures> | undefined, base: Readonly<CanvasFeatures> = EDITOR_CANVAS_FEATURES): CanvasFeatures {
  return { ...base, ...overrides };
}

/** Options of `useSelection` derived from the features. */
export interface SelectionGestures {
  /** Any click selection at all. */
  select: boolean;
  /** Modifier-click, marquee, Shift line/range select. */
  multi: boolean;
  move: boolean;
  rotate: boolean;
  kindHandles: boolean;
}

/** The selection gestures a feature set allows. */
export function selectionGestures(f: CanvasFeatures): SelectionGestures {
  const select = f.selection !== 'none';
  return {
    select,
    multi: f.selection === 'multi',
    move: select && f.move,
    rotate: select && f.rotate,
    kindHandles: select && f.kindHandles,
  };
}
