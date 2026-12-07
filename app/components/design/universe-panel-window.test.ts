// @vitest-environment node
/** Fader panel windowing math: group positions, mounted slices, scroll targets. */
import { describe, expect, it } from 'vitest';
import type { ChannelGroup, ChannelInfo } from './universe-channel-groups';
import {
  channelX,
  groupWidth,
  layoutGroups,
  windowGroups,
  windowRange,
  FADER_GAP,
  FADER_STRIDE,
  FADER_WIDTH,
  SEPARATOR_WIDTH,
  WINDOW_OVERSCAN,
  WINDOW_STEP,
} from './universe-panel-window';

/** Groups of the given sizes covering consecutive channels of universe 3. */
function groupsOf(...sizes: number[]): ChannelGroup[] {
  let local = 0;
  return sizes.map((size, g) => ({
    label: `G${g}`,
    isAssigned: g % 2 === 0,
    channels: Array.from({ length: size }, (): ChannelInfo => {
      local += 1;
      return { dmxAddress: 1024 + local, localAddress: local, bufferIndex: 1024 + local - 1, fixture: null, channel: null, isAssigned: g % 2 === 0 };
    }),
  }));
}

describe('layoutGroups', () => {
  it('places groups like the former flex row (gap, separator, gap between groups)', () => {
    const layout = layoutGroups(groupsOf(3, 1, 508));
    const between = FADER_GAP + SEPARATOR_WIDTH + FADER_GAP;
    expect(layout.starts).toEqual([0, groupWidth(3) + between, groupWidth(3) + groupWidth(1) + 2 * between]);
    expect(layout.total).toBe(groupWidth(3) + groupWidth(1) + groupWidth(508) + 2 * between);
    expect(groupWidth(3)).toBe(3 * FADER_WIDTH + 2 * FADER_GAP);
  });

  it('handles an empty universe', () => {
    expect(layoutGroups([])).toEqual({ starts: [], total: 0 });
  });
});

describe('windowRange', () => {
  it('covers the viewport plus overscan in whole steps', () => {
    const [from, to] = windowRange(1000, 1500);
    expect(from % WINDOW_STEP).toBe(0);
    expect(to % WINDOW_STEP).toBe(0);
    expect(from).toBeLessThanOrEqual(1000 - WINDOW_OVERSCAN);
    expect(to).toBeGreaterThanOrEqual(2500 + WINDOW_OVERSCAN);
    expect(to - from).toBeLessThanOrEqual(1500 + 2 * WINDOW_OVERSCAN + 2 * WINDOW_STEP);
  });

  it('stays put while the scroll position moves inside one step', () => {
    expect(windowRange(WINDOW_STEP * 5 + 1, 1216)).toEqual(windowRange(WINDOW_STEP * 5 + WINDOW_STEP - 1, 1216));
    expect(windowRange(0, 1216)[0]).toBe(0);
  });
});

describe('windowGroups', () => {
  it('mounts only the fader slice of a strip that is inside the range', () => {
    const groups = groupsOf(510, 2);
    const layout = layoutGroups(groups);
    const [from, to] = windowRange(100 * FADER_STRIDE, 1500);
    const windowed = windowGroups(groups, layout, from, to);
    expect(windowed).toHaveLength(1);
    const strip = windowed[0]!;
    expect(strip.width).toBe(groupWidth(510));
    expect(strip.channels.length).toBeLessThan(80);
    // The slice covers the viewport and starts where the padding says.
    expect(strip.first * FADER_STRIDE).toBeLessThanOrEqual(100 * FADER_STRIDE);
    expect((strip.first + strip.channels.length) * FADER_STRIDE).toBeGreaterThanOrEqual(100 * FADER_STRIDE + 1500);
    expect(strip.channels[0]).toBe(groups[0]!.channels[strip.first]);
  });

  it('mounts every fader exactly once across adjacent ranges', () => {
    const groups = groupsOf(7, 30, 1, 170, 304);
    const layout = layoutGroups(groups);
    const seen: number[] = [];
    for (let from = 0; from < layout.total; from += WINDOW_STEP) {
      // Half-open ranges: a fader belongs to the range its left edge is in.
      for (const item of windowGroups(groups, layout, from, from + WINDOW_STEP - 1)) {
        for (const [i, ch] of item.channels.entries()) {
          const x = item.x + (item.first + i) * FADER_STRIDE;
          if (x >= from && x < from + WINDOW_STEP) seen.push(ch.localAddress);
        }
      }
    }
    expect(seen).toEqual(Array.from({ length: 512 }, (_, i) => i + 1));
  });

  it('keeps short groups whole and marks separators', () => {
    const groups = groupsOf(3, 4, 505);
    const layout = layoutGroups(groups);
    const windowed = windowGroups(groups, layout, 0, 1000);
    expect(windowed.map(w => w.index)).toEqual([0, 1, 2]);
    expect(windowed[0]!.channels).toBe(groups[0]!.channels);
    expect(windowed.map(w => w.separator)).toEqual([true, true, false]);
    // Far right: only the last group.
    expect(windowGroups(groups, layout, layout.total - 500, layout.total).map(w => w.index)).toEqual([2]);
  });
});

describe('channelX', () => {
  it('returns the content position of a channel, mounted or not', () => {
    const groups = groupsOf(3, 4, 505);
    const layout = layoutGroups(groups);
    expect(channelX(groups, layout, 1024)).toBe(0);
    expect(channelX(groups, layout, 1024 + 3)).toBe(layout.starts[1]);
    expect(channelX(groups, layout, 1024 + 7 + 400)).toBe(layout.starts[2]! + 400 * FADER_STRIDE);
    expect(channelX(groups, layout, 5)).toBe(-1);
  });
});
