import { toRaw } from 'vue';
import type { Channel } from '~/utils/engine/core/channel';

/**
 * First-channel lookups of a fixture's channel list for the properties
 * panel, built once per list (O(channels)) instead of a scan per lookup.
 *
 * Every row of the panel resolves its representative channel per selected
 * fixture: the first channel of its type, or of its type and (normalized)
 * channel name. A 170-head strip has 510 rows, each scanning 510 channels
 * with a `toLowerCase().trim()` per candidate — ~2.6M steps and string
 * allocations per strip, re-run on every value change while the panel is open.
 *
 * Results are identical to the scans: the index keeps the first position per
 * key. Lists are not mutated in place in the app (fixtures get new arrays);
 * a changed length or a cached position that no longer holds a matching
 * channel rebuilds the index anyway. Reactive proxies and raw objects are
 * matched alike (as Vue's instrumented `indexOf` does); lookups return the
 * element read through the given list, like `find`.
 */

/** The name key a channel is matched by (`oflChannelName ?? type`, lower case, trimmed). */
export function channelNameKey(c: Channel): string {
  return (c.oflChannelName ?? c.type).toLowerCase().trim();
}

/** Positions of the first channel per type and per type + name key, and of every channel. */
interface ChannelIndex {
  count: number;
  firstByType: Map<string, number>;
  firstByTypeName: Map<string, number>;
  position: Map<Channel, number>;
}

const indexes = new WeakMap<readonly Channel[], ChannelIndex>();

/** Builds the index of `list` (raw array, raw channels). */
function build(list: readonly Channel[]): ChannelIndex {
  const channels = toRaw(list);
  const firstByType = new Map<string, number>();
  const firstByTypeName = new Map<string, number>();
  const position = new Map<Channel, number>();
  for (let i = 0; i < channels.length; i++) {
    const c = channels[i]!;
    if (!firstByType.has(c.type)) firstByType.set(c.type, i);
    const key = `${c.type}\u0000${channelNameKey(c)}`;
    if (!firstByTypeName.has(key)) firstByTypeName.set(key, i);
    if (!position.has(c)) position.set(c, i);
  }
  const index = { count: channels.length, firstByType, firstByTypeName, position };
  indexes.set(channels, index);
  return index;
}

/** The (current) index of `channels`. */
function indexOf(list: readonly Channel[]): ChannelIndex {
  const channels = toRaw(list);
  const index = indexes.get(channels);
  return index && index.count === channels.length ? index : build(channels);
}

/** First channel of `type` (= `channels.find(c => c.type === type)`). */
export function firstChannelOfType(channels: readonly Channel[], type: string): Channel | undefined {
  let i = indexOf(channels).firstByType.get(type);
  if (i !== undefined && channels[i]?.type !== type) i = build(channels).firstByType.get(type);
  return i === undefined ? undefined : channels[i];
}

/**
 * First channel of `type` whose name key equals `nameKey` (=
 * `channels.find(c => c.type === type && channelNameKey(c) === nameKey)`).
 */
export function firstChannelOfTypeNamed(channels: readonly Channel[], type: string, nameKey: string): Channel | undefined {
  const key = `${type}\u0000${nameKey}`;
  let i = indexOf(channels).firstByTypeName.get(key);
  if (i !== undefined) {
    const c = channels[i];
    if (!c || c.type !== type || channelNameKey(c) !== nameKey) i = build(channels).firstByTypeName.get(key);
  }
  return i === undefined ? undefined : channels[i];
}

/** Position of `channel` in `channels`, -1 when absent (= `channels.indexOf(channel)`). */
export function channelPosition(channels: readonly Channel[], channel: Channel): number {
  const raw = toRaw(channel);
  const i = indexOf(channels).position.get(raw);
  // Absent from a current index: not in the list (no rebuild per miss).
  if (i === undefined) return -1;
  if (toRaw(channels)[i] === raw) return i;
  const j = build(channels).position.get(raw);
  return j === undefined ? -1 : j;
}
