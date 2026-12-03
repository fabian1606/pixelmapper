/**
 * Horizontal windowing of the fader panel (`UniversePanel.vue`): a universe has
 * 512 faders (about 19,500 px), of which a few dozen are on screen. The panel
 * lays its groups out at computed x positions and mounts only the faders
 * inside the visible window, so changing the universe or scrolling the address
 * grid mounts tens of faders instead of 512.
 *
 * Pure geometry, no DOM: positions follow the panel's former flex layout
 * (fader 36 px, 2 px gap, a 5 px separator between groups).
 */
import type { ChannelGroup, ChannelInfo } from './universe-channel-groups';

// ── Geometry ────────────────────────────────────────────────────────────────

/** Width of one fader column. */
export const FADER_WIDTH = 36;
/** Gap between faders and between groups / separators. */
export const FADER_GAP = 2;
/** Distance from one fader to the next inside a group. */
export const FADER_STRIDE = FADER_WIDTH + FADER_GAP;
/** Separator between groups: 1 px line plus 2 px margin on each side. */
export const SEPARATOR_WIDTH = 5;
/** Offset of the separator line inside its 5 px box. */
export const SEPARATOR_LINE_OFFSET = 2;
/** The window moves in steps of this many pixels (8 faders), not per scrolled pixel. */
export const WINDOW_STEP = FADER_STRIDE * 8;
/** Faders kept mounted beyond each viewport edge. */
export const WINDOW_OVERSCAN = FADER_STRIDE * 8;

/** Width of a group of `count` faders. */
export function groupWidth(count: number): number {
  return count <= 0 ? 0 : count * FADER_WIDTH + (count - 1) * FADER_GAP;
}

/** Left edge of every group plus the total content width. */
export interface PanelLayout {
  starts: number[];
  total: number;
}

/** Lay the groups out left to right: group, gap, separator, gap, group, … */
export function layoutGroups(groups: readonly ChannelGroup[]): PanelLayout {
  const starts: number[] = new Array(groups.length);
  let x = 0;
  for (let i = 0; i < groups.length; i++) {
    starts[i] = x;
    x += groupWidth(groups[i]!.channels.length);
    if (i < groups.length - 1) x += FADER_GAP + SEPARATOR_WIDTH + FADER_GAP;
  }
  return { starts, total: x };
}

// ── Window ──────────────────────────────────────────────────────────────────

/** Pixel range of the content that is mounted, snapped to `WINDOW_STEP`. */
export function windowRange(scrollLeft: number, viewportWidth: number): [number, number] {
  const from = Math.floor((scrollLeft - WINDOW_OVERSCAN) / WINDOW_STEP) * WINDOW_STEP;
  const to = Math.ceil((scrollLeft + viewportWidth + WINDOW_OVERSCAN) / WINDOW_STEP) * WINDOW_STEP;
  return [Math.max(0, from), Math.max(0, to)];
}

/** One group inside the window with the slice of its faders that is mounted. */
export interface WindowedGroup {
  group: ChannelGroup;
  /** Index of the group in the universe's group list. */
  index: number;
  /** Left edge of the group in content pixels. */
  x: number;
  /** Full width of the group (banner width). */
  width: number;
  /** Index of the first mounted fader inside the group. */
  first: number;
  /** The mounted faders. */
  channels: ChannelInfo[];
  /** Whether a separator follows the group. */
  separator: boolean;
}

/** First group whose right edge reaches `x` (binary search over the starts). */
function firstGroupAt(groups: readonly ChannelGroup[], starts: readonly number[], x: number): number {
  let lo = 0;
  let hi = groups.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid]! + groupWidth(groups[mid]!.channels.length) < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The groups and fader slices intersecting the pixel range `[from, to]`. */
export function windowGroups(groups: readonly ChannelGroup[], layout: PanelLayout, from: number, to: number): WindowedGroup[] {
  const result: WindowedGroup[] = [];
  for (let i = firstGroupAt(groups, layout.starts, from); i < groups.length; i++) {
    const x = layout.starts[i]!;
    if (x > to) break;
    const group = groups[i]!;
    const count = group.channels.length;
    // Fader slice of the group inside the range.
    const first = Math.max(0, Math.floor((from - x) / FADER_STRIDE));
    const last = Math.min(count - 1, Math.floor((to - x) / FADER_STRIDE));
    result.push({
      group,
      index: i,
      x,
      width: groupWidth(count),
      first,
      channels: first === 0 && last === count - 1 ? group.channels : group.channels.slice(first, last + 1),
      separator: i < groups.length - 1,
    });
  }
  return result;
}

/** Content x of the fader with `bufferIndex`, or -1 when the universe has no such channel. */
export function channelX(groups: readonly ChannelGroup[], layout: PanelLayout, bufferIndex: number): number {
  for (let i = 0; i < groups.length; i++) {
    const channels = groups[i]!.channels;
    const firstIndex = channels[0]?.bufferIndex;
    if (firstIndex === undefined) continue;
    // Channels of a group are contiguous in the buffer.
    const offset = bufferIndex - firstIndex;
    if (offset >= 0 && offset < channels.length) return layout.starts[i]! + offset * FADER_STRIDE;
  }
  return -1;
}
