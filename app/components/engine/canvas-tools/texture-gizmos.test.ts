/**
 * Texture handles (texture package 2026-12), pure geometry: arrow view and
 * drags, cells grid view and drags, labels.
 */
import { describe, it, expect } from 'vitest';
import { MIN_ARROW_LENGTH, MIN_CELL_SIZE } from '~/utils/effects/texture-features';
import type { TextureArrow, TextureCells, Vec2 } from '~/utils/effects/types';
import {
  arrowDragPatch,
  arrowTitle,
  cellsGridView,
  cellsMovePatch,
  cellsSizePatch,
  NOISE_ARROW_TITLE,
  textureArrowView,
  textureGizmoLabel,
  textureGizmoPatch,
  WAVE_ARROW_TITLE,
} from './texture-gizmos';

/** 1000 px per normalized unit, no pan. */
const project = (p: Vec2) => ({ x: p.x * 1000, y: p.y * 1000 });
const VIEWPORT = { width: 1000, height: 1000 };

const ARROW: TextureArrow = { from: { x: 0.2, y: 0.5 }, to: { x: 0.4, y: 0.5 } };
const CELLS: TextureCells = { shape: 'squares', origin: { x: 0.5, y: 0.5 }, size: 0.1 };

describe('arrow', () => {
  it('draws the line to the head base and the head at the tip', () => {
    const v = textureArrowView(ARROW, project, 'T');
    expect(v.start).toEqual({ x: 200, y: 500 });
    expect(v.tip).toEqual({ x: 400, y: 500 });
    expect(v.lineEnd.x).toBeLessThan(400);
    expect(v.head.startsWith('400,500')).toBe(true);
    expect(v.title).toBe('T');
  });

  it('titles noise as drift and waves as lines', () => {
    expect(arrowTitle({ kind: 'noise' })).toBe(NOISE_ARROW_TITLE);
    expect(arrowTitle({ kind: 'strobe' })).toBe(WAVE_ARROW_TITLE);
  });

  it('move shifts the whole start arrow by the pointer offset', () => {
    const { arrow } = arrowDragPatch(ARROW, 'move', { x: 0.2, y: 0.5 }, { x: 0.3, y: 0.6 });
    expect(arrow.from.x).toBeCloseTo(0.3);
    expect(arrow.from.y).toBeCloseTo(0.6);
    expect(arrow.to.x).toBeCloseTo(0.5);
    expect(arrow.to.y).toBeCloseTo(0.6);
  });

  it('tip puts the head on the pointer, clamped to the minimum length', () => {
    expect(arrowDragPatch(ARROW, 'tip', { x: 0.4, y: 0.5 }, { x: 0.2, y: 0.8 }).arrow).toEqual({ from: { x: 0.2, y: 0.5 }, to: { x: 0.2, y: 0.8 } });
    const short = arrowDragPatch(ARROW, 'tip', { x: 0.4, y: 0.5 }, { x: 0.2, y: 0.501 }).arrow;
    expect(short.to.x).toBeCloseTo(0.2);
    expect(short.to.y).toBeCloseTo(0.5 + MIN_ARROW_LENGTH);
    // On the tail: start direction (+x) at the minimum length.
    const onTail = arrowDragPatch(ARROW, 'tip', { x: 0.4, y: 0.5 }, { x: 0.2, y: 0.5 }).arrow;
    expect(onTail.to.x).toBeCloseTo(0.2 + MIN_ARROW_LENGTH);
    expect(onTail.to.y).toBeCloseTo(0.5);
  });
});

describe('cells grid', () => {
  it('draws the checker grid with the move handle on the origin and the square one cell along the angle', () => {
    const v = cellsGridView({ ...CELLS, angle: Math.PI / 2 }, project, 1000, VIEWPORT);
    expect(v.shape).toBe('checker');
    expect(v.cell).toBeCloseTo(100);
    expect(v.angle).toBeCloseTo(90);
    expect(v.move).toEqual({ x: 500, y: 500 });
    expect(v.handle!.x).toBeCloseTo(500);
    expect(v.handle!.y).toBeCloseTo(600);
  });

  it('maps hex and voronoi to the pattern grid cell shapes', () => {
    expect(cellsGridView({ ...CELLS, shape: 'hex' }, project, 1000, VIEWPORT).cells.length).toBeGreaterThan(0);
    expect(cellsGridView({ ...CELLS, shape: 'voronoi' }, project, 1000, VIEWPORT).shape).toBe('voronoi');
  });

  it('move shifts the origin by the pointer offset, size and angle stay', () => {
    const { cells } = cellsMovePatch({ ...CELLS, angle: 1 }, { x: 0.5, y: 0.5 }, { x: 0.6, y: 0.4 });
    expect(cells.origin.x).toBeCloseTo(0.6);
    expect(cells.origin.y).toBeCloseTo(0.4);
    expect(cells.size).toBe(0.1);
    expect(cells.angle).toBe(1);
  });

  it('size handle sets size and rotation from origin → pointer', () => {
    const { cells } = cellsSizePatch(CELLS, { x: 0.5, y: 0.7 });
    expect(cells.size).toBeCloseTo(0.2);
    expect(cells.angle).toBeCloseTo(Math.PI / 2);
    expect(cellsSizePatch(CELLS, { x: 0.5, y: 0.5 }).cells).toMatchObject({ size: MIN_CELL_SIZE, angle: 0 });
  });
});

describe('drag patch + labels', () => {
  it('patches from the drag-start value by role', () => {
    const grab = { x: 0.4, y: 0.5 };
    expect(textureGizmoPatch({ type: 'texture-gizmo', id: 't', role: 'arrowTip', grab, startArrow: ARROW }, { x: 0.6, y: 0.5 }))
      .toEqual({ arrow: { from: ARROW.from, to: { x: 0.6, y: 0.5 } } });
    expect(textureGizmoPatch({ type: 'texture-gizmo', id: 't', role: 'cellsSize', grab, startCells: CELLS }, { x: 0.8, y: 0.5 }))
      .toMatchObject({ cells: { size: expect.closeTo(0.3), angle: 0 } });
    expect(textureGizmoPatch({ type: 'texture-gizmo', id: 't', role: 'cellsMove', grab }, { x: 0, y: 0 })).toEqual({});
  });

  it('labels every role', () => {
    expect(['arrowMove', 'arrowTip', 'cellsMove', 'cellsSize'].map(r => textureGizmoLabel(r as never)))
      .toEqual(['Move Arrow', 'Change Arrow', 'Move Cells', 'Change Cells']);
  });
});
