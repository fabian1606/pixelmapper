/**
 * Pure helpers of "Set up devices": the placeholder row and the overlap count.
 */
import { describe, expect, it } from 'vitest';
import { overlappingIds } from './overlaps';
import { rowPositions } from './row-layout';

describe('rowPositions', () => {
  it('lays fixtures out left to right below the existing scene and wraps at its width', () => {
    // Scene 0…10 wide, bottom at 5.
    const existing = [{ position: { x: 5, y: 4 }, size: { x: 10, y: 2 } }];
    const out = rowPositions(existing, Array.from({ length: 4 }, () => ({ x: 4, y: 1 })));
    // Below the scene (gap 0.75 × row height), left-aligned with it.
    expect(out[0]).toEqual({ x: 2, y: 5 + 0.75 + 0.5 });
    expect(out[1]!.x).toBe(7); // 4 wide + 1 gap
    // A third one would end at 14 > 10: it wraps.
    expect(out[2]!.x).toBe(2);
    expect(out[2]!.y).toBeCloseTo(out[0]!.y + 1.75);
  });

  it('centres the block on an empty canvas and fits ten per row', () => {
    const out = rowPositions([], Array.from({ length: 11 }, () => ({ x: 0.02, y: 0.01 })));
    // 10 per row: 10 × 0.02 + 9 × 0.005 gap = 0.245 wide, two rows 0.01 + 0.0075 + 0.01 high.
    expect(out[0]!.x).toBeCloseTo(0.5 - 0.245 / 2 + 0.01);
    expect(out[0]!.y).toBeCloseTo(0.5 - 0.0275 / 2 + 0.005);
    expect(out[9]!.y).toBeCloseTo(out[0]!.y);
    expect(out[10]!.y).toBeGreaterThan(out[0]!.y);
    expect(out[10]!.x).toBeCloseTo(out[0]!.x);
  });
});

describe('overlappingIds', () => {
  it('finds the fixtures sharing a channel within one universe', () => {
    const span = (id: string, universe: number, localAddress: number, channelCount: number) => ({ id, universe, localAddress, channelCount });
    const ids = overlappingIds([span('a', 1, 1, 12), span('b', 1, 7, 12), span('c', 1, 30, 4), span('d', 2, 7, 12)]);
    expect([...ids].sort()).toEqual(['a', 'b']);
  });
});
