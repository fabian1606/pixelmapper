// ── Patch order sort ──────────────────────────────────────────────────────
//
// Sorts fixtures by (universe, local address), stable — the order of the
// patch table. Equivalent to `[...items].sort((a, b) => a.universe -
// b.universe || a.localAddress - b.localAddress)` but reads each getter once
// per item instead of per comparison and sorts packed numeric keys with the
// native typed-array sort. Already-sorted input is detected in O(n).

/** What the sort reads from an item. */
export interface PatchAddressed {
  readonly universe: number;
  readonly localAddress: number;
}

/** Largest integer that packs losslessly into a float64. */
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** Returns a new array sorted by (universe, localAddress), stable. */
export function sortByPatchAddress<T extends PatchAddressed>(items: readonly T[]): T[] {
  const n = items.length;
  const uni = new Float64Array(n);
  const addr = new Float64Array(n);
  let sorted = true;
  let integral = true;
  let minU = Infinity, maxU = -Infinity, minA = Infinity, maxA = -Infinity;
  for (let i = 0; i < n; i++) {
    const it = items[i]!;
    const u = it.universe;
    const a = it.localAddress;
    uni[i] = u;
    addr[i] = a;
    if (!Number.isInteger(u) || !Number.isInteger(a)) integral = false;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (a < minA) minA = a;
    if (a > maxA) maxA = a;
    if (sorted && i > 0 && (uni[i - 1]! > u || (uni[i - 1]! === u && addr[i - 1]! > a))) sorted = false;
  }
  if (sorted) return items.slice();

  // Packed key: ((u - minU) * spanA + (a - minA)) * n + index → unique,
  // ordered like the comparator, ties broken by original index (stable).
  const spanA = maxA - minA + 1;
  const spanU = maxU - minU + 1;
  if (integral && spanU * spanA * n <= MAX_SAFE) {
    const keys = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      keys[i] = ((uni[i]! - minU) * spanA + (addr[i]! - minA)) * n + i;
    }
    keys.sort();
    const out = new Array<T>(n);
    for (let i = 0; i < n; i++) out[i] = items[keys[i]! % n]!;
    return out;
  }

  // Fallback (non-integer or huge values): index sort on the cached keys.
  const order = Array.from({ length: n }, (_, i) => i);
  order.sort((x, y) => (uni[x]! - uni[y]!) || (addr[x]! - addr[y]!) || (x - y));
  return order.map((i) => items[i]!);
}
