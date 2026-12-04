/**
 * Temporarily held layers (live layer flash, preset-layers plan §6) on top
 * of the lasting assignments. While layers are held, `activeLayers` is the
 * look (lasting + held); a lasting change made meanwhile (a layer button, a
 * section slot, a preset switch, Step back) must change the lasting part,
 * or releasing the flash would bring the old assignments back and lose it.
 *
 * The live flash stack (`live-ops/layer-buttons.ts`) registers itself here
 * while something is held; the activation entry points read it. No overlay
 * (the normal case) costs one null check.
 */
import type { LayerAssignment } from '~/utils/layers/types';

/** The held-layer stack as the activation code sees it. */
export interface LayerOverlay {
  /** The lasting assignments under the held layers. */
  base(): readonly LayerAssignment[];
  /** Replaces the lasting assignments (a lasting change while layers are held). */
  setBase(next: readonly LayerAssignment[]): void;
  /** The look: `base` with every held layer assigned on top. */
  compose(base: readonly LayerAssignment[]): LayerAssignment[];
}

let current: LayerOverlay | null = null;

/** Registers (or with null removes) the held-layer stack. */
export function setLayerOverlay(next: LayerOverlay | null): void {
  current = next;
}

/** The held-layer stack, null while nothing is held. */
export function layerOverlay(): LayerOverlay | null {
  return current;
}
