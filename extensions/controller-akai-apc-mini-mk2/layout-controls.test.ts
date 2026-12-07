/**
 * Button hit areas of the APC Mini mk2 twin must match the button paths in
 * `layout.svg` (incl. the rounded corners) — labels, flash icons and
 * long-press bars are centered on these rects.
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { controls } from './layout-controls';

const svg = readFileSync(fileURLToPath(new URL('./layout.svg', import.meta.url)), 'utf8');

/**
 * Bounding box of a rounded button path `M right,top l0,H c… l-W,0 c… …`:
 * the straight segments plus one corner radius (from the first curve) per side.
 */
function pathBox(svgId: string) {
  const d = new RegExp(`id="${svgId}"[^>]*\\sd="([^"]+)"`).exec(svg)?.[1];
  if (!d) return null;
  const m = /^M([\d.]+),([\d.]+)l0,([\d.]+)c[\d.,\s-]+-([\d.]+),([\d.]+)l-([\d.]+),0/.exec(d);
  if (!m) return null;
  const [right, top, h, radius, , w] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as number[];
  return { x: right! - w! - 2 * radius!, y: top! - radius!, w: w! + 2 * radius!, h: h! + 2 * radius! };
}

describe('APC Mini mk2 layout controls', () => {
  const buttons = controls.filter(c => c.type === 'button');

  it.each(buttons.map(c => [c.id, c] as const))('%s matches its SVG path', (_id, c) => {
    const box = pathBox(c.svgId!);
    expect(box).not.toBeNull();
    expect(c.rect.x).toBeCloseTo(box!.x, 2);
    expect(c.rect.y).toBeCloseTo(box!.y, 2);
    expect(c.rect.w).toBeCloseTo(box!.w, 2);
    expect(c.rect.h).toBeCloseTo(box!.h, 2);
  });
});
