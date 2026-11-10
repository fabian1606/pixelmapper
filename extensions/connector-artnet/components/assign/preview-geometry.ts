/**
 * Geometry of the Assign Devices preview: fits the fixtures' normalized
 * canvas positions into a box and decides how each is drawn — long
 * fixtures (bars, tubes) as rotated rounded rectangles, compact ones
 * (heads, pars) as circles — with the name tag below.
 */
import type { AssignFixture } from '../../devices/assignment';

/** One fixture placed in the preview box. */
export interface PreviewShape {
  fixture: AssignFixture;
  /** Centre in box units. */
  x: number;
  y: number;
  /** Drawn as a circle (compact fixture). */
  round: boolean;
  /** Circle radius. */
  r: number;
  /** Rectangle width / height before rotation. */
  w: number;
  h: number;
  rotation: number;
  /** Text of the name tag and its width; top of the tag. */
  label: string;
  labelWidth: number;
  labelY: number;
}

/** Margin around the drawing (box units), room for the hint and the tags. */
const PAD = { x: 60, top: 44, bottom: 40 };
/** Smallest drawn extent, so tiny fixtures stay clickable. */
const MIN_EXTENT = 14;
/** Aspect ratio from which a fixture counts as long. */
const LONG_RATIO = 2;
/** Approximate width of one character of the 11 px tag text. */
const CHAR_WIDTH = 6.2;

/**
 * Places `fixtures` into a `width` × `height` box, keeping their proportions.
 * Tags of fixtures outside `universe` (the port's) name their universe.
 */
export function fitFixtures(fixtures: readonly AssignFixture[], width: number, height: number, universe: number | null): PreviewShape[] {
  if (!fixtures.length) return [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const f of fixtures) {
    const ext = Math.max(f.size.x, f.size.y) / 2;
    minX = Math.min(minX, f.position.x - ext);
    maxX = Math.max(maxX, f.position.x + ext);
    minY = Math.min(minY, f.position.y - ext);
    maxY = Math.max(maxY, f.position.y + ext);
  }
  const spanX = Math.max(maxX - minX, 1e-6);
  const spanY = Math.max(maxY - minY, 1e-6);
  const innerW = width - 2 * PAD.x;
  const innerH = height - PAD.top - PAD.bottom;
  const scale = Math.min(innerW / spanX, innerH / spanY);
  // Centre the drawing in the box.
  const offX = PAD.x + (innerW - spanX * scale) / 2;
  const offY = PAD.top + (innerH - spanY * scale) / 2;

  return fixtures.map((fixture) => {
    const x = offX + (fixture.position.x - minX) * scale;
    const y = offY + (fixture.position.y - minY) * scale;
    const w = Math.max(fixture.size.x * scale, MIN_EXTENT);
    const h = Math.max(fixture.size.y * scale, MIN_EXTENT / 2);
    const long = Math.max(w, h) / Math.max(Math.min(w, h), 1) >= LONG_RATIO;
    const r = Math.max(Math.min(w, h) / 2, MIN_EXTENT / 2);
    const label = fixture.universe === universe ? fixture.name : `${fixture.name} · U${fixture.universe}`;
    const reach = long ? Math.max(w, h) / 2 * Math.abs(Math.sin((fixture.rotation * Math.PI) / 180)) + Math.min(w, h) / 2 : r;
    return {
      fixture, x, y, round: !long, r, w, h, rotation: fixture.rotation, label,
      labelWidth: label.length * CHAR_WIDTH + 14,
      labelY: y + reach + 6,
    };
  });
}
