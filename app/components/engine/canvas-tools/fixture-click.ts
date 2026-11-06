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
