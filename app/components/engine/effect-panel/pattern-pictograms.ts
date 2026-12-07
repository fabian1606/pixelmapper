/**
 * Pictograms of the pattern dropdowns (approved UX F-A and SH-A): each fold
 * shows its look as a row of six cells (lit = full, unlit = faint), each
 * shape a tiny drawing of its cells. Plain functional SVG components in
 * `currentColor`, sized by the caller like the Lucide icons next to them.
 */
import { h } from 'vue';
import type { Component, VNode } from 'vue';
import type { PatternFold, PatternShape } from '~/utils/effects/types';

/** Opacity of an unlit cell. */
const DIM = 0.3;

/** A 24×24 SVG component from its children. */
function picto(name: string, children: () => VNode[]): Component {
  return {
    name,
    setup: (_: unknown, { attrs }: { attrs: Record<string, unknown> }) => () =>
      h('svg', { viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true', ...attrs }, children()),
  };
}

/** Six cells, lit by `lit[i]`. */
function cells(lit: readonly number[]): VNode[] {
  return lit.map((on, i) => h('rect', { x: 0.5 + i * 4, y: 7, width: 3, height: 10, rx: 0.8, opacity: on ? 1 : DIM }));
}

/** Pictogram of each fold. */
export const FOLD_PICTOGRAMS: Record<string, Component> = {
  1: picto('FoldOne', () => cells([1, 0, 0, 0, 0, 0])),
  2: picto('FoldEvery2', () => cells([1, 0, 1, 0, 1, 0])),
  3: picto('FoldEvery3', () => cells([1, 0, 0, 1, 0, 0])),
  4: picto('FoldEvery4', () => cells([1, 0, 0, 0, 1, 0])),
  pairs: picto('FoldPairs', () => cells([1, 1, 0, 0, 1, 1])),
  halves: picto('FoldHalves', () => cells([1, 1, 1, 0, 0, 0])),
};

/** Stroke-only children (rings, diamonds). */
const stroke = { fill: 'none', stroke: 'currentColor', 'stroke-width': 2 };

/** Pie slice `k` of eight around (12, 12). */
function slice(k: number): VNode {
  const a0 = (k * Math.PI) / 4;
  const a1 = a0 + Math.PI / 4;
  const p = (a: number) => `${(12 + Math.cos(a) * 10).toFixed(2)} ${(12 + Math.sin(a) * 10).toFixed(2)}`;
  return h('path', { d: `M12 12 L${p(a0)} A10 10 0 0 1 ${p(a1)} Z`, opacity: k % 2 ? DIM : 1 });
}

/** Pointy-top hexagon of width 9.4 around (cx, cy). */
function hexagon(cx: number, cy: number, opacity: number): VNode {
  const r = 5.4;
  const pts = Array.from({ length: 6 }, (_, k) => {
    const a = ((30 + 60 * k) * Math.PI) / 180;
    return `${(cx + r * Math.cos(a)).toFixed(2)},${(cy + r * Math.sin(a)).toFixed(2)}`;
  });
  return h('polygon', { points: pts.join(' '), opacity });
}

/** Pictogram of each shape. */
export const SHAPE_PICTOGRAMS: Record<PatternShape, Component> = {
  stripes: picto('ShapeStripes', () => [0, 1, 2, 3].map(i =>
    h('polygon', { points: `${i * 6 - 3},22 ${i * 6 + 1},22 ${i * 6 + 9},2 ${i * 6 + 5},2`, opacity: i % 2 ? DIM : 1 }))),
  checker: picto('ShapeChecker', () => [0, 1, 2].flatMap(r => [0, 1, 2].map(c =>
    h('rect', { x: 2 + c * 7, y: 2 + r * 7, width: 6, height: 6, rx: 0.8, opacity: (r + c) % 2 ? DIM : 1 })))),
  rings: picto('ShapeRings', () => [
    h('circle', { cx: 12, cy: 12, r: 9.5, ...stroke }),
    h('circle', { cx: 12, cy: 12, r: 5.5, ...stroke, opacity: DIM }),
    h('circle', { cx: 12, cy: 12, r: 2 }),
  ]),
  diamonds: picto('ShapeDiamonds', () => [
    h('polygon', { points: '12,2 22,12 12,22 2,12', ...stroke }),
    h('polygon', { points: '12,7.5 16.5,12 12,16.5 7.5,12', opacity: DIM }),
  ]),
  sectors: picto('ShapeSectors', () => Array.from({ length: 8 }, (_, k) => slice(k))),
  // Irregular cells: five polygons sharing their edges, every other one faint.
  voronoi: picto('ShapeVoronoi', () => [
    h('polygon', { points: '2,2 11,2 9.5,9 2,11' }),
    h('polygon', { points: '11,2 22,2 22,8 14,11 9.5,9', opacity: DIM }),
    h('polygon', { points: '2,11 9.5,9 14,11 12,17 2,22', opacity: DIM }),
    h('polygon', { points: '14,11 22,8 22,22 16,22 12,17' }),
    h('polygon', { points: '2,22 12,17 16,22', opacity: DIM }),
  ]),
  // Three pointy-top hexagons in a honeycomb, one per colour of the 3-colouring.
  hex: picto('ShapeHex', () => [
    hexagon(7, 7.5, 1),
    hexagon(17, 7.5, DIM),
    hexagon(12, 16.2, 0.6),
  ]),
};

/** Pictogram of a fold. */
export function foldPictogram(fold: PatternFold): Component {
  return FOLD_PICTOGRAMS[String(fold)] ?? FOLD_PICTOGRAMS[2]!;
}
