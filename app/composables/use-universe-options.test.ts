// @vitest-environment node
/** Universe option texts of the connections page (same strings as the former inline template). */
import { describe, expect, it } from 'vitest';
import { buildUniverseOptions } from './use-universe-options';

describe('buildUniverseOptions', () => {
  it('lists 1…max(total, 1) with " (unused)" for universes without fixtures', () => {
    expect(buildUniverseOptions(new Set([2]), 3).map(o => o.label)).toEqual(['U1 (unused)', 'U2', 'U3 (unused)']);
    expect(buildUniverseOptions(new Set(), 0).map(o => o.label)).toEqual(['U1 (unused)']);
  });

  it('matches the former includes()-based labels at 2,000 universes', () => {
    const used = Array.from({ length: 700 }, (_, i) => 1 + i * 3);
    const options = buildUniverseOptions(new Set(used), 2000);
    expect(options).toHaveLength(2000);
    for (const o of options) {
      expect(o.label).toBe(`U${o.universe}${used.includes(o.universe) ? '' : ' (unused)'}`);
      expect(o.used).toBe(used.includes(o.universe));
    }
  });
});
