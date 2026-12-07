// @vitest-environment node
/** Window math of the windowed tables (PatchTable, share page). */
import { describe, expect, it } from 'vitest';
import { computeRowWindow, pitchFromTops, spacerHeight } from './row-window';

describe('computeRowWindow', () => {
  const base = { count: 1000, pitch: 33, overscan: 0 };

  it('covers exactly the visible rows without overscan', () => {
    expect(computeRowWindow({ ...base, viewTop: 0, viewBottom: 330 })).toEqual({ start: 0, end: 10 });
    expect(computeRowWindow({ ...base, viewTop: 40, viewBottom: 100 })).toEqual({ start: 1, end: 4 });
  });

  it('adds overscan on both sides and clamps to the table', () => {
    expect(computeRowWindow({ ...base, overscan: 66, viewTop: 330, viewBottom: 660 })).toEqual({ start: 8, end: 22 });
    expect(computeRowWindow({ ...base, overscan: 1000, viewTop: 0, viewBottom: 100 })).toEqual({ start: 0, end: 34 });
    expect(computeRowWindow({ ...base, overscan: 100, viewTop: 32900, viewBottom: 33500 })).toEqual({ start: 993, end: 1000 });
  });

  it('views above the table start at row 0 (header still on screen)', () => {
    expect(computeRowWindow({ ...base, viewTop: -40, viewBottom: 560 })).toEqual({ start: 0, end: 17 });
  });

  it('keeps one row when the view is entirely off the table', () => {
    expect(computeRowWindow({ ...base, viewTop: 99999, viewBottom: 100500 })).toEqual({ start: 999, end: 1000 });
    expect(computeRowWindow({ ...base, viewTop: -900, viewBottom: -500 })).toEqual({ start: 0, end: 1 });
  });

  it('renders everything while the pitch is unknown, nothing for an empty table', () => {
    expect(computeRowWindow({ ...base, pitch: 0, viewTop: 0, viewBottom: 10 })).toEqual({ start: 0, end: 1000 });
    expect(computeRowWindow({ ...base, count: 0, viewTop: 0, viewBottom: 10 })).toEqual({ start: 0, end: 0 });
  });
});

describe('spacerHeight', () => {
  it('replaces k rows minus the spacer row\'s own border', () => {
    expect(spacerHeight(10, 33, 1)).toBe(329);
    expect(spacerHeight(1, 32.5, 1)).toBe(31.5);
    expect(spacerHeight(0, 33, 1)).toBe(0);
  });
});

describe('pitchFromTops', () => {
  it('uses the most frequent row distance', () => {
    expect(pitchFromTops([0, 33, 66, 99, 133, 166])).toBe(33);
    expect(pitchFromTops([10.5, 43, 75.5, 108])).toBe(32.5);
  });

  it('needs two rows', () => {
    expect(pitchFromTops([5])).toBe(0);
  });
});
