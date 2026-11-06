/**
 * Overlay fixture clicks (Motion / Texture tab, Select tool): jump to
 * another fixture, empty click clears the selection (closes the panel).
 */
import { describe, it, expect } from 'vitest';
import type { SceneNode } from '~/utils/engine/core/group';
import { createStackClickCycler, overlayClickSelection, pickStackHit } from './fixture-click';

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

describe('pickStackHit (click-cycling through overlapping fixtures)', () => {
  const stack = ['near', 'mid', 'far'];
  const selected = (ids: string[]) => (id: string) => ids.includes(id);

  it('the first click takes the nearest fixture', () => {
    expect(pickStackHit(stack, null, 10, 10, selected([]))).toBe('near');
  });

  it('another click at the same spot takes the next one, wrapping around', () => {
    expect(pickStackHit(stack, { x: 10, y: 10, id: 'near' }, 11, 10, selected(['near']))).toBe('mid');
    expect(pickStackHit(stack, { x: 10, y: 10, id: 'mid' }, 10, 12, selected(['mid']))).toBe('far');
    expect(pickStackHit(stack, { x: 10, y: 10, id: 'far' }, 10, 10, selected(['far']))).toBe('near');
  });

  it('a click elsewhere starts again at the nearest', () => {
    expect(pickStackHit(stack, { x: 10, y: 10, id: 'near' }, 30, 10, selected(['near']))).toBe('near');
  });

  it('no cycling when the previous pick is no longer selected', () => {
    expect(pickStackHit(stack, { x: 10, y: 10, id: 'near' }, 10, 10, selected([]))).toBe('near');
  });

  it('an empty stack hits nothing', () => {
    expect(pickStackHit([], null, 0, 0, selected([]))).toBeUndefined();
  });

  it('the cycler remembers its picks: near → mid → far → near', () => {
    const cycler = createStackClickCycler();
    let sel: string[] = [];
    const order: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++) {
      const id = cycler.pick(stack, 50, 50, selected(sel));
      order.push(id);
      sel = id ? [id] : [];
    }
    expect(order).toEqual(['near', 'mid', 'far', 'near']);
  });

  it('a single-fixture stack keeps picking that fixture', () => {
    const cycler = createStackClickCycler();
    expect(cycler.pick(['a'], 5, 5, () => false)).toBe('a');
    expect(cycler.pick(['a'], 5, 5, () => true)).toBe('a');
  });
});
