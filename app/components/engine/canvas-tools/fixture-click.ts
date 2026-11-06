/**
 * Fixture selection from a press on the effect overlay (Motion / Texture
 * tab with the Select tool, rule 13 as amended).
 *
 * The overlay keeps owning the pointer there (no hover, no fixture drags),
 * but a plain click still moves the fixture selection: on a fixture the
 * panel jumps to it and stays open, on empty canvas the selection clears,
 * which closes the panel. Same group/drill rules as the regular canvas
 * click (`resolveClickSelection`), without double-click drilling.
 */
import type { SceneNode } from '~/utils/engine/core/group';
import { buildSelectionPath, resolveClickSelection } from '~/utils/engine/selection-logic';

/**
 * Next fixture selection for an overlay click, or null when it stays as is
 * (an additive Ctrl/Cmd click on empty canvas).
 */
export function overlayClickSelection(
  fixture: SceneNode | null,
  selected: Set<string | number>,
  additive: boolean,
): Set<string | number> | null {
  if (!fixture) return additive ? null : new Set();
  return resolveClickSelection(buildSelectionPath(fixture, selected), selected, false, additive).nextSelected;
}

// ── Click-cycling through overlapping fixtures (view faces, Phase 4) ─────────

/** Screen distance (px) within which a repeated click counts as "the same spot". */
export const STACK_CLICK_TOLERANCE_PX = 4;

/** The last fixture picked from a hit stack, with the viewport point of that click. */
export interface StackClick {
  x: number;
  y: number;
  id: string;
}

/**
 * Picks the fixture for a click from the hit stack (ids near → far). The
 * first click takes the nearest; another click at (nearly) the same spot
 * while the previously picked fixture is still selected takes the next one
 * behind it, wrapping around at the end. Undefined for an empty stack.
 */
export function pickStackHit(
  stack: readonly string[],
  prev: StackClick | null,
  x: number,
  y: number,
  isSelected: (id: string) => boolean,
  tolerancePx = STACK_CLICK_TOLERANCE_PX,
): string | undefined {
  if (stack.length === 0) return undefined;
  if (prev && Math.hypot(x - prev.x, y - prev.y) <= tolerancePx && isSelected(prev.id)) {
    const i = stack.indexOf(prev.id);
    if (i !== -1) return stack[(i + 1) % stack.length];
  }
  return stack[0];
}

/**
 * Stateful wrapper around `pickStackHit` for one canvas: remembers the last
 * pick so the next click at the same spot can cycle on.
 */
export function createStackClickCycler(tolerancePx = STACK_CLICK_TOLERANCE_PX) {
  let prev: StackClick | null = null;
  return {
    /** Picks (and remembers) the fixture for a click at (x, y). */
    pick(stack: readonly string[], x: number, y: number, isSelected: (id: string) => boolean): string | undefined {
      const id = pickStackHit(stack, prev, x, y, isSelected, tolerancePx);
      prev = id === undefined ? null : { x, y, id };
      return id;
    },
    /** Forgets the last pick (e.g. after a click on empty canvas). */
    reset() {
      prev = null;
    },
  };
}
