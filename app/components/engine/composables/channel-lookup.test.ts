/**
 * Indexed first-channel lookups of the properties panel: identical to the
 * `find` / `indexOf` scans they replace, proxy-agnostic, and O(1) per lookup.
 */
import { describe, expect, it } from 'vitest';
import { reactive } from 'vue';
import type { Channel } from '~/utils/engine/core/channel';
import { seededRandom } from '~/utils/engine/perf-test-helpers';
import { channelNameKey, channelPosition, firstChannelOfType, firstChannelOfTypeNamed } from './channel-lookup';

const TYPES = ['RED', 'GREEN', 'BLUE', 'DIMMER', 'PAN'] as const;
const NAMES = [undefined, 'Red', ' red ', 'Dimmer', 'Pan Fine', 'RED'];

/** Random channel list (repeated types and names, as strips and multi-instance fixtures). */
function channels(n: number, seed: number): Channel[] {
  const r = seededRandom(seed);
  return Array.from({ length: n }, (_, i) => ({
    type: TYPES[Math.floor(r() * TYPES.length)]!,
    role: 'COLOR',
    addressOffset: i,
    oflChannelName: NAMES[Math.floor(r() * NAMES.length)],
  }) as Channel);
}

describe('channel lookups', () => {
  it('match the find / indexOf scans for every type, name key and channel', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const list = channels(60, seed);
      for (const type of [...TYPES, 'NONE']) {
        expect(firstChannelOfType(list, type)).toBe(list.find(c => c.type === type));
        for (const name of ['red', 'dimmer', 'pan fine', 'pan', 'blue']) {
          expect(firstChannelOfTypeNamed(list, type, name)).toBe(list.find(c => c.type === type && channelNameKey(c) === name));
        }
      }
      for (const c of list) expect(channelPosition(list, c)).toBe(list.indexOf(c));
      expect(channelPosition(list, channels(1, 99)[0]!)).toBe(-1);
    }
  });

  it('handles reactive lists like the raw ones (elements read through the given list)', () => {
    const raw = channels(30, 7);
    const proxied = reactive(raw) as Channel[];
    const red = firstChannelOfType(proxied, 'RED');
    expect(red).toBe(proxied.find(c => c.type === 'RED'));
    // Raw and proxied channels are found at the same position.
    const i = raw.findIndex(c => c.type === 'RED');
    expect(channelPosition(proxied, raw[i]!)).toBe(i);
    expect(channelPosition(raw, proxied[i]!)).toBe(i);
  });

  it('follows a replaced list', () => {
    const a = channels(10, 3);
    expect(firstChannelOfType(a, a[4]!.type)).toBe(a.find(c => c.type === a[4]!.type));
    const b = [...a].reverse();
    expect(firstChannelOfType(b, a[4]!.type)).toBe(b.find(c => c.type === a[4]!.type));
  });

  it('answers many lookups on a large list without rescanning (strip panel: rows × channels)', () => {
    const list = channels(3000, 11);
    const t0 = performance.now();
    for (let k = 0; k < 3000; k++) {
      firstChannelOfTypeNamed(list, 'RED', 'red');
      channelPosition(list, list[k]!);
    }
    // 9M scan steps before; now one index build plus O(1) lookups.
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
