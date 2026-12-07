/** Texture units resolved on the host (`texture-units.ts`). */
import { describe, expect, it } from 'vitest';
import { createTexture } from './defaults';
import { cellPhase, needsUnitTable, textureUnitTable } from './texture-units';
import type { PatternFixture } from './pattern-units';

/** Fixtures at points (one head each), ids f0, f1, … */
const rig = (points: [number, number][]): PatternFixture[] => points.map(([x, y], i) => ({ id: `f${i}`, fixturePosition: { x, y } }));
const all = (fixtures: PatternFixture[]) => ({ fixtureIds: fixtures.map(f => f.id) });

describe('textureUnitTable', () => {
  it('sends no table for pixel textures (today)', () => {
    const fixtures = rig([[0.1, 0.5], [0.2, 0.5]]);
    expect(needsUnitTable(createTexture('noise'))).toBe(false);
    expect(textureUnitTable(all(fixtures), createTexture('noise'), fixtures)).toBeNull();
    // Cells without a grid: every head keeps its own value.
    expect(textureUnitTable(all(fixtures), createTexture('noise', { unit: 'cells' }), fixtures)).toBeNull();
  });

  it('only picks the effect fixtures', () => {
    const fixtures = rig([[0.1, 0.5], [0.2, 0.5], [0.3, 0.5]]);
    const table = textureUnitTable({ fixtureIds: ['f0', 'f2'] }, createTexture('sparkle', { unit: 'fixture' }), fixtures)!;
    expect(table.entries.map(e => e.fixtureId)).toEqual(['f0', 'f2']);
  });

  it('heads of multi-head fixtures share a fixture unit; ids are stable', () => {
    const fixtures: PatternFixture[] = [{ id: 'a', fixturePosition: { x: 0.5, y: 0.5 }, heads: [{ x: 0.4, y: 0.5, lx: 0, ly: 0 }, { x: 0.6, y: 0.5, lx: 0, ly: 0 }] }];
    const a = textureUnitTable(all(fixtures), createTexture('noise', { unit: 'fixture' }), fixtures)!;
    const b = textureUnitTable(all(fixtures), createTexture('noise', { unit: 'fixture' }), fixtures)!;
    expect(a.entries).toEqual([{ fixtureId: 'a', head: null, unit: 0 }]);
    expect(a.units[0]!.id).toBe(b.units[0]!.id);
    // Cells: one entry per head.
    const cells = textureUnitTable(all(fixtures), createTexture('noise', { unit: 'cells', cells: { shape: 'squares', origin: { x: 0.5, y: 0 }, size: 1 } }), fixtures)!;
    expect(cells.entries.map(e => [e.head, e.unit])).toEqual([[0, 0], [1, 1]]);
  });

  it('colours hexagons in three phases and squares as a checker', () => {
    expect([cellPhase('squares', { i: 0, j: 0, id: 0 }), cellPhase('squares', { i: 1, j: 0, id: 0 }), cellPhase('squares', { i: -1, j: 0, id: 0 })]).toEqual([0, 0.5, 0.5]);
    // Hex neighbours (axial differences (1, 0), (0, 1), (1, −1)) never share a phase.
    const hex = (i: number, j: number) => cellPhase('hex', { i, j, id: 0 });
    const c = hex(0, 0);
    for (const [i, j] of [[1, 0], [-1, 0], [0, 1], [-1, 1], [0, -1], [-1, -1]] as const) expect(hex(i, j)).not.toBe(c);
    expect(new Set([hex(0, 0), hex(1, 0), hex(2, 0)]).size).toBe(3);
    // Voronoi: a hash, 0 or ½.
    expect([0, 0.5]).toContain(cellPhase('voronoi', { i: 3, j: 4, id: 0x9000_0000 }));
  });
});
