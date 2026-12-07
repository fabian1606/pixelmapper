/**
 * Builders for the canvas payload (`FixtureCanvasData` of
 * `rs-engine/canvas/src/types.rs`, serde names) used by the visual scenes
 * and the benchmark. Everything here is pure data — it runs in Bun (to list
 * scenes) and in the browser page (to build them).
 */

// ── Payload types (mirror rs-engine/canvas/src/types.rs) ─────────────────────

/** RGB triple, 0–255 per channel. */
export type Rgb = [number, number, number];
/** RGBA bytes, as the canvas expects body colours. */
export type Rgba = [number, number, number, number];
/** Projected fixture-local axes `[a, b, c, d]` (see `affine.rs`). */
export type Mat = [number, number, number, number];
/** A point in world pixels. */
export type Pt = [number, number];

/** One COLOR-role channel: DMX index plus the RGB it adds at full level. */
export interface ColorChannel { index: number; r: number; g: number; b: number }
/** One COLOR_WHEEL channel: 256-entry RGB LUT (768 bytes). */
export interface LutChannel { index: number; lut: number[] }
/** One SHUTTER channel: 256-entry frequency LUT (-1 closed, 0 open, >0 Hz). */
export interface ShutterChannel { index: number; freq: number[] }

/** Photometry fields shared by beams and single-head fixtures. */
export interface Photometry {
  colorChannels?: ColorChannel[];
  dimmerIndex?: number | null;
  colorLuts?: LutChannel[];
  shutterChannels?: ShutterChannel[];
  dimmerIndices?: number[];
}

/** One beam (head) of a fixture. */
export interface Beam extends Photometry {
  id: string;
  localX: number;
  localY: number;
  svgElementId?: string;
  emitters?: Pt[];
  emitterRadius?: number;
}

/** Stroke / fill of a kind body primitive. */
export interface BodyStyle { stroke?: Rgba; fill?: Rgba }

/** Kind body primitive in world pixels (serde tag `type`). */
export type BodyPrimitive =
  | { type: 'polyline'; points: Pt[]; closed?: boolean; width: number; style?: BodyStyle }
  | { type: 'polygon'; points: Pt[]; style?: BodyStyle }
  | { type: 'circle'; center: Pt; radius: number; style?: BodyStyle }
  | { type: 'rect'; rect: [number, number, number, number]; radius?: number; style?: BodyStyle };

/** Kind handle in world pixels. */
export interface Handle { id: string; x: number; y: number; role: 'anchor' | 'vertex' | 'midpoint' | 'rotate' }

/** Pick mark of a fixture. */
export type PickMark = 'none' | 'available' | 'taken' | 'current';

/** One fixture as `sync_fixtures` parses it. */
export interface FixtureData extends Photometry {
  id: string;
  name: string;
  worldX: number;
  worldY: number;
  width: number;
  height: number;
  transform?: Mat;
  depth?: number;
  muted?: boolean;
  highlighted?: boolean;
  mark?: PickMark;
  editMode?: boolean;
  svg: string | null;
  beams?: Beam[];
  channelStart: number;
  body?: BodyPrimitive[];
  handles?: Handle[];
  focusedHandle?: string | null;
}

/** Flags any builder accepts and copies onto the fixture. */
export type FixtureFlags = Partial<Pick<FixtureData,
  'name' | 'depth' | 'muted' | 'highlighted' | 'mark' | 'editMode' | 'focusedHandle' | 'transform'>>;

// ── Constants and small helpers ──────────────────────────────────────────────

/** World size in pixels, like `WORLD_WIDTH` / `WORLD_HEIGHT` of `app/utils/engine/constants.ts`. */
export const WORLD = 3000;
/** Half size of a fixture body per size unit (`FIXTURE_RADIUS`). */
export const FIXTURE_RADIUS = 18;
/** Default kind strip stroke (dark substrate). */
export const STRIP_STROKE: Rgba = [40, 40, 40, 220];

/** Rotation matrix `[cos, sin, -sin, cos]` of an angle in degrees. */
export function rot(deg: number): Mat {
  const a = (deg * Math.PI) / 180;
  // Round so the JSON is identical on every runtime.
  const c = Math.round(Math.cos(a) * 1e6) / 1e6;
  const s = Math.round(Math.sin(a) * 1e6) / 1e6;
  return [c, s, -s, c];
}

/** Deterministic colour of a parameter t ∈ [0, 1) on a hue wheel. */
export function hue(t: number): Rgb {
  const h = ((t % 1) + 1) % 1 * 6;
  const i = Math.floor(h);
  const f = h - i;
  const q = Math.round(255 * (1 - f));
  const p = Math.round(255 * f);
  // Integer RGB, full saturation and value.
  const table: Rgb[] = [[255, p, 0], [q, 255, 0], [0, 255, p], [0, q, 255], [p, 0, 255], [255, 0, q]];
  return table[i % 6]!;
}

/** RGB colour channels of a head starting at DMX index `start`. */
export function rgbChannels(start: number): ColorChannel[] {
  return [
    { index: start, r: 255, g: 0, b: 0 },
    { index: start + 1, r: 0, g: 255, b: 0 },
    { index: start + 2, r: 0, g: 0, b: 255 },
  ];
}

/** Axis-aligned bounds of a point list. */
function bounds(points: Pt[]): { minX: number; minY: number; maxX: number; maxY: number } {
  const xs = points.map(p => p[0]);
  const ys = points.map(p => p[1]);
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}

/** Evenly spaced points along a polyline (by arc length, cell centres). */
export function samplePolyline(points: Pt[], count: number): Pt[] {
  const seg: number[] = [];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const d = Math.hypot(points[i]![0] - points[i - 1]![0], points[i]![1] - points[i - 1]![1]);
    seg.push(d);
    total += d;
  }
  const out: Pt[] = [];
  for (let k = 0; k < count; k++) {
    let t = ((k + 0.5) / count) * total;
    let i = 0;
    // Walk the segments until the target length falls inside one.
    while (i < seg.length - 1 && t > seg[i]!) { t -= seg[i]!; i++; }
    const a = points[i]!;
    const b = points[i + 1]!;
    const u = seg[i]! > 0 ? t / seg[i]! : 0;
    out.push([Math.round((a[0] + (b[0] - a[0]) * u) * 100) / 100, Math.round((a[1] + (b[1] - a[1]) * u) * 100) / 100]);
  }
  return out;
}

// ── Rig: fixtures + DMX values of one scene ──────────────────────────────────

/** Collects the fixtures of one scene and their DMX values (channels are allocated in order). */
export class Rig {
  /** Fixtures in payload order. */
  readonly fixtures: FixtureData[] = [];
  /** DMX values by absolute 0-based index. */
  private readonly values = new Map<number, number>();
  /** Next free DMX channel. */
  private nextChannel = 0;
  /** Running fixture id counter. */
  private nextId = 0;

  /** Reserves `n` consecutive DMX channels and returns the first index. */
  alloc(n: number): number {
    const start = this.nextChannel;
    this.nextChannel += n;
    return start;
  }

  /** Sets one DMX value. */
  set(index: number, value: number): void {
    this.values.set(index, value & 255);
  }

  /** Writes an RGB triple at `start`. */
  setRgb(start: number, rgb: Rgb): void {
    this.set(start, rgb[0]);
    this.set(start + 1, rgb[1]);
    this.set(start + 2, rgb[2]);
  }

  /** A new unique fixture id. */
  newId(prefix: string): string {
    return `${prefix}-${this.nextId++}`;
  }

  /** The DMX buffer (whole universes) with all values set. */
  dmx(): Uint8Array {
    const size = Math.max(512, Math.ceil((this.nextChannel + 1) / 512) * 512);
    const buf = new Uint8Array(size);
    for (const [i, v] of this.values) buf[i] = v;
    return buf;
  }

  /** Adds a finished fixture. */
  add(f: FixtureData): FixtureData {
    this.fixtures.push(f);
    return f;
  }

  /** Base fixture at world pixel (x, y) with the given flags. */
  private base(prefix: string, x: number, y: number, w: number, h: number, flags: FixtureFlags): FixtureData {
    const id = this.newId(prefix);
    return {
      id,
      name: flags.name ?? id,
      worldX: x / WORLD,
      worldY: y / WORLD,
      width: w,
      height: h,
      transform: flags.transform ?? [1, 0, 0, 1],
      depth: flags.depth ?? 0,
      svg: null,
      channelStart: this.nextChannel,
      ...flags,
    };
  }

  /**
   * Single RGB head. `fixtureLevel` puts the channels on the fixture
   * instead of one beam (both paths exist in the renderer).
   */
  rgbHead(x: number, y: number, rgb: Rgb, opts: FixtureFlags & { w?: number; h?: number; fixtureLevel?: boolean } = {}): FixtureData {
    const { w = 1, h = 1, fixtureLevel = false, ...flags } = opts;
    const f = this.base('head', x, y, w, h, flags);
    const start = this.alloc(3);
    this.setRgb(start, rgb);
    if (fixtureLevel) f.colorChannels = rgbChannels(start);
    else f.beams = [{ id: '1', localX: 0, localY: 0, colorChannels: rgbChannels(start) }];
    return this.add(f);
  }

  /** Head with arbitrary photometry on its single beam (dimmer-only, wheel, shutter …). */
  photoHead(x: number, y: number, photo: Photometry, opts: FixtureFlags & { w?: number; h?: number } = {}): FixtureData {
    const { w = 1, h = 1, ...flags } = opts;
    const f = this.base('photo', x, y, w, h, flags);
    f.beams = [{ id: '1', localX: 0, localY: 0, ...photo }];
    return this.add(f);
  }

  /**
   * Multi-head matrix of `cols × rows` RGB heads (cell = world px per head
   * before the transform). Colours come from `color(col, row)`.
   */
  matrix(x: number, y: number, cols: number, rows: number, opts: FixtureFlags & {
    cell?: number;
    color?: (c: number, r: number) => Rgb;
  } = {}): FixtureData {
    const { cell = 18, color = (c, r) => hue((c + r * cols) / (cols * rows)), ...flags } = opts;
    const f = this.base('matrix', x, y, (cols * cell) / (2 * FIXTURE_RADIUS), (rows * cell) / (2 * FIXTURE_RADIUS), flags);
    const start = this.alloc(cols * rows * 3);
    f.beams = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        this.setRgb(start + i * 3, color(c, r));
        f.beams.push({
          id: String(i + 1),
          localX: (c + 0.5) / cols - 0.5,
          localY: (r + 0.5) / rows - 0.5,
          colorChannels: rgbChannels(start + i * 3),
        });
      }
    }
    return this.add(f);
  }

  /**
   * Fixture-kind LED strip along a polyline: a dark body polyline (width 5),
   * `pixels` beams with `emittersPerPixel` emitters each, and handles
   * (anchor at the start, vertices, midpoints).
   */
  kindStrip(points: Pt[], pixels: number, opts: FixtureFlags & {
    emittersPerPixel?: number;
    emitterRadius?: number;
    color?: (i: number) => Rgb;
    stroke?: Rgba;
  } = {}): FixtureData {
    const { emittersPerPixel = 1, emitterRadius = 0, color = i => hue(i / pixels), stroke = STRIP_STROKE, ...flags } = opts;
    const b = bounds(points);
    const f = this.base('strip', (b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2,
      Math.max((b.maxX - b.minX) / 2, 8) / FIXTURE_RADIUS, Math.max((b.maxY - b.minY) / 2, 8) / FIXTURE_RADIUS, flags);
    const start = this.alloc(pixels * 3);
    const dots = samplePolyline(points, pixels * emittersPerPixel);
    f.body = [{ type: 'polyline', points, width: 5, style: { stroke } }];
    f.beams = [];
    for (let i = 0; i < pixels; i++) {
      this.setRgb(start + i * 3, color(i));
      f.beams.push({
        id: String(i + 1),
        localX: 0,
        localY: 0,
        colorChannels: rgbChannels(start + i * 3),
        emitters: dots.slice(i * emittersPerPixel, (i + 1) * emittersPerPixel),
        emitterRadius,
      });
    }
    f.handles = kindHandles(points);
    return this.add(f);
  }

  /** Fixture-kind fixture from explicit primitives and beams (world px). */
  kind(body: BodyPrimitive[], beams: Beam[], handles: Handle[], flags: FixtureFlags = {}): FixtureData {
    const pts: Pt[] = [];
    for (const p of body) {
      if (p.type === 'circle') pts.push([p.center[0] - p.radius, p.center[1] - p.radius], [p.center[0] + p.radius, p.center[1] + p.radius]);
      else if (p.type === 'rect') pts.push([p.rect[0], p.rect[1]], [p.rect[0] + p.rect[2], p.rect[1] + p.rect[3]]);
      else pts.push(...p.points);
    }
    for (const beam of beams) pts.push(...(beam.emitters ?? []));
    const b = bounds(pts);
    const f = this.base('kind', (b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2,
      Math.max((b.maxX - b.minX) / 2, 8) / FIXTURE_RADIUS, Math.max((b.maxY - b.minY) / 2, 8) / FIXTURE_RADIUS, flags);
    f.body = body;
    f.beams = beams;
    f.handles = handles;
    return this.add(f);
  }

  /** Custom SVG fixture whose beams map onto SVG element ids. */
  svgFixture(x: number, y: number, svg: string, elementIds: string[], colors: Rgb[], opts: FixtureFlags & { w?: number; h?: number } = {}): FixtureData {
    const { w = 2, h = 1.2, ...flags } = opts;
    const f = this.base('svg', x, y, w, h, flags);
    f.svg = svg;
    const start = this.alloc(elementIds.length * 3);
    f.beams = elementIds.map((eid, i) => {
      this.setRgb(start + i * 3, colors[i % colors.length]!);
      return {
        id: String(i + 1),
        localX: elementIds.length > 1 ? (i + 0.5) / elementIds.length - 0.5 : 0,
        localY: 0,
        colorChannels: rgbChannels(start + i * 3),
        svgElementId: eid,
      };
    });
    return this.add(f);
  }
}

/** Kind handles of a polyline: anchor at the first point, vertices, midpoints. */
export function kindHandles(points: Pt[]): Handle[] {
  const handles: Handle[] = [{ id: 'anchor', x: points[0]![0], y: points[0]![1], role: 'anchor' }];
  points.forEach((p, i) => handles.push({ id: `v${i}`, x: p[0], y: p[1], role: 'vertex' }));
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    handles.push({ id: `m${i}`, x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, role: 'midpoint' });
  }
  return handles;
}
