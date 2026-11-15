/**
 * Host views (API 1.12): the app's own editor components, embeddable in an
 * extension's dialog or panel — the same component the editor uses, in an
 * embedded mode. Render with `<component :is="view" … />`; props and emits
 * follow the contracts below.
 *
 * @example
 * const SceneCanvas = useHostView('sceneCanvas');
 * // <component :is="SceneCanvas" :selected-ids="new Set([id])" :pickable="canTake" @pick="place" />
 */
import type { Component } from 'vue';
import type { FixtureId } from './model';
import { getHostApi } from './host';

/** Names of the host views. */
export type HostViewName = 'sceneCanvas' | 'addressGrid';

/**
 * Tools an embedded `sceneCanvas` may offer — the editor canvas offers only
 * what is switched on (default: none, look only with zoom/pan).
 */
export interface SceneCanvasFeatures {
  /** Click selection: `multi` (modifier-click, marquee, Shift line), `single`, `none`. */
  selection: 'multi' | 'single' | 'none';
  /** Drag selected fixtures to move them. */
  move: boolean;
  /** Rotate through the rotation zone. */
  rotate: boolean;
  /** Swap handles (switch positions) on a multi-selection. */
  swap: boolean;
  /** Kind fixture handles. */
  kindHandles: boolean;
  /** Fixture names: `zoom` — only when zoomed in (default, like the editor); `always` — at every zoom level. */
  labels: 'zoom' | 'always';
}

/**
 * Props of `sceneCanvas`: the editor's fixture canvas (same component,
 * renderer, fixtures and live output), fitted to its box, zoom/pan with the
 * trackpad. Editing tools only as given in `features`; their changes go
 * through the history like in the editor.
 */
export interface SceneCanvasProps {
  /** Tools the canvas offers (default: look only). */
  features?: Partial<SceneCanvasFeatures>;
  /** Selection shown (and changed by the `selection` tool: `update:selectedIds`). */
  selectedIds?: ReadonlySet<FixtureId>;
  /** Fixtures a click picks (emits `pick`); a drag still moves when `move` is on. */
  pickable?: (id: FixtureId) => boolean;
  /** Fixtures drawn greyed out (e.g. the ones that cannot be picked). */
  dimmed?: (id: FixtureId) => boolean;
  /**
   * Pick mark per fixture — always the same ring, only the colour differs:
   * `current` — selection yellow ("this one"), `available` — white ("can
   * be picked"), `taken` — white plus a check badge ("already taken, can
   * still be picked"); null = no mark.
   */
  marks?: (id: FixtureId) => 'available' | 'taken' | 'current' | null;
  /**
   * Fixtures that blink white on the canvas (2 Hz like the editor's
   * Highlight), by id — like RDM Identify independent of DMX addresses, so
   * fixtures sharing channels do not blink along. Nothing is output.
   */
  highlight?: readonly FixtureId[];
}

/** Emits of `sceneCanvas`. */
export interface SceneCanvasEmits {
  /** The nearest pickable fixture under a click. */
  'pick': [id: FixtureId];
  /** The selection tool changed the selection. */
  'update:selectedIds': [ids: Set<FixtureId>];
  /**
   * Right-click: the nearest fixture under the pointer (null on empty
   * canvas), the normalized canvas position (top view) and the client
   * coordinates to open a menu at.
   */
  'context': [target: SceneCanvasContext];
}

/** Target of a right-click on `sceneCanvas`. */
export interface SceneCanvasContext {
  id: FixtureId | null;
  /** Normalized world position (0–1, like `FixtureView.position`). */
  position: { x: number; y: number };
  clientX: number;
  clientY: number;
}

/**
 * Props of `addressGrid`: the raw-mode address grid (512 cells per
 * universe, overlaps red). Dragging a fixture changes its address through
 * the history as a normal user change (guards and patch observers see it).
 */
export interface AddressGridProps {
  /** Only these universes; default every universe with fixtures. */
  universes?: readonly number[];
  /** Selection shown; clicks then emit `select` instead of changing the editor's selection. */
  selectedIds?: ReadonlySet<FixtureId>;
}

/** Emits of `addressGrid`. */
export interface AddressGridEmits {
  /** A fixture was clicked (only with `selectedIds`). */
  select: [id: FixtureId];
}

/** The host's component for `name`, or null when the host has none (e.g. a headless host). */
export function useHostView(name: HostViewName): Component | null {
  return getHostApi().hostViews?.[name] ?? null;
}
