/**
 * Overlay fixture clicks (Motion / Texture tab, Select tool): jump to
 * another fixture, empty click clears the selection (closes the panel).
 */
import { describe, it, expect } from 'vitest';
import type { SceneNode } from '~/utils/engine/core/group';
import { overlayClickSelection } from './fixture-click';

/** Minimal scene node: id + parent chain is all the click rules read. */
function node(id: string, parent: SceneNode | null = null): SceneNode {
  return { id, parent } as unknown as SceneNode;
}

describe('overlayClickSelection', () => {
  it('a click on another fixture selects it alone', () => {
    expect(overlayClickSelection(node('b'), new Set(['a']), false)).toEqual(new Set(['b']));
  });

  it('an empty click clears the selection', () => {
    expect(overlayClickSelection(null, new Set(['a']), false)).toEqual(new Set());
  });

  it('an additive empty click keeps the selection', () => {
    expect(overlayClickSelection(null, new Set(['a']), true)).toBeNull();
  });

  it('an additive click toggles the fixture', () => {
    expect(overlayClickSelection(node('b'), new Set(['a']), true)).toEqual(new Set(['a', 'b']));
  });
});
