/**
 * Stacked-fixture detection of `fixtures.arrange` verify.
 *
 * The check used to compare every placed fixture with every other one
 * (O(n²): 5·10⁹ distance tests for 100k fixtures). `closePairs` buckets the
 * points into a uniform grid and only compares neighbours, returning exactly
 * the pairs (and in exactly the order) of the nested loop
 * `for i < j: if (!(hypot(a - b) >= minDistance)) yield [i, j]`.
 */

/** A placed point. */
export interface PlanarPoint {
  x: number;
  y: number;
}

/** Coordinates beyond this fall back to the exact nested loop (grid cell math loses precision). */
const MAX_GRID_COORD = 1e6;

/** True when the pair counts as stacked (the original predicate, NaN included). */
function stacked(a: PlanarPoint, b: PlanarPoint, minDistance: number): boolean {
  return !(Math.hypot(a.x - b.x, a.y - b.y) >= minDistance);
}

/** Reference nested loop (also the fallback for non-finite / huge coordinates). */
export function closePairsNaive(points: readonly PlanarPoint[], minDistance: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (stacked(points[i]!, points[j]!, minDistance)) out.push([i, j]);
    }
  }
  return out;
}

/**
 * Index pairs `[i, j]` (i < j) closer than `minDistance`, sorted by i then j —
 * identical to `closePairsNaive`, in O(n + pairs) for spread-out points.
 */
export function closePairs(points: readonly PlanarPoint[], minDistance: number): Array<[number, number]> {
  const gridSafe = minDistance > 0 && points.every(p =>
    Number.isFinite(p.x) && Number.isFinite(p.y) && Math.abs(p.x) <= MAX_GRID_COORD && Math.abs(p.y) <= MAX_GRID_COORD);
  if (!gridSafe) return closePairsNaive(points, minDistance);

  // Cells twice the distance: two points closer than `minDistance` differ by
  // < 0.5 cell per axis (plus rounding), so they sit in the same or an
  // adjacent cell.
  const size = minDistance * 2;
  const cellOf = (p: PlanarPoint): [number, number] => [Math.floor(p.x / size), Math.floor(p.y / size)];
  const key = (cx: number, cy: number) => `${cx},${cy}`;
  const cells = new Map<string, number[]>();
  points.forEach((p, i) => {
    const [cx, cy] = cellOf(p);
    const k = key(cx, cy);
    const list = cells.get(k);
    if (list) list.push(i);
    else cells.set(k, [i]);
  });

  const out: Array<[number, number]> = [];
  points.forEach((p, i) => {
    const [cx, cy] = cellOf(p);
    const hits: number[] = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const j of cells.get(key(cx + dx, cy + dy)) ?? []) {
          if (j > i && stacked(p, points[j]!, minDistance)) hits.push(j);
        }
      }
    }
    hits.sort((a, b) => a - b);
    for (const j of hits) out.push([i, j]);
  });
  return out;
}

// ── Distance to the nearest target ──────────────

/** Reference: `Math.min(...targets.map(hypot)) > maxDistance` (NaN anywhere → false). */
function farFromAllNaive(p: PlanarPoint, targets: readonly PlanarPoint[], maxDistance: number): boolean {
  // Loop instead of spreading (a spread of >~100k arguments overflows the stack).
  let min = Infinity;
  for (const t of targets) {
    const d = Math.hypot(p.x - t.x, p.y - t.y);
    if (Number.isNaN(d)) return false;
    if (d < min) min = d;
  }
  return min > maxDistance;
}

/** True when both coordinates are finite and small enough for grid cell math. */
function gridCoord(p: PlanarPoint): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y) && Math.abs(p.x) <= MAX_GRID_COORD && Math.abs(p.y) <= MAX_GRID_COORD;
}

/**
 * Predicate "farther than `maxDistance` from every target", i.e.
 * `Math.min(...targets.map(t => hypot(p - t))) > maxDistance` as used by the
 * grid / distribute / align branch of `distanceFromShape`. Targets are
 * bucketed once; each query checks the neighbouring cells only (targets
 * outside them are > 2·maxDistance away). Non-finite or huge coordinates use
 * the exact scan.
 */
export function createFarFromAll(targets: readonly PlanarPoint[], maxDistance: number): (p: PlanarPoint) => boolean {
  const gridSafe = maxDistance > 0 && targets.every(gridCoord);
  if (!gridSafe) return p => farFromAllNaive(p, targets, maxDistance);
  const size = maxDistance * 2;
  const key = (cx: number, cy: number) => `${cx},${cy}`;
  const cells = new Map<string, PlanarPoint[]>();
  for (const t of targets) {
    const k = key(Math.floor(t.x / size), Math.floor(t.y / size));
    const list = cells.get(k);
    if (list) list.push(t);
    else cells.set(k, [t]);
  }
  return (p) => {
    if (!gridCoord(p)) return farFromAllNaive(p, targets, maxDistance);
    if (targets.length === 0) return Infinity > maxDistance;
    const cx = Math.floor(p.x / size);
    const cy = Math.floor(p.y / size);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const t of cells.get(key(cx + dx, cy + dy)) ?? []) {
          if (!(Math.hypot(p.x - t.x, p.y - t.y) > maxDistance)) return false;
        }
      }
    }
    return true;
  };
}
