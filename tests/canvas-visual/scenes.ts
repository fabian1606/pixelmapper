/**
 * Deterministic visual scenes of the editor canvas (fixed DMX values, fixed
 * elapsed time, fixed camera). Each scene is built lazily so `run.ts` can
 * list names without building payloads; the page builds and draws them.
 */

import type { FixtureData, Pt, Rgb } from './fixture-builders';
import { Rig, hue, rot, rgbChannels, samplePolyline } from './fixture-builders';

// ── Scene types ─────────────────────────────────────────────────────────────

/** Remote collaborator selection entry (`set_remote_selections`). */
export interface RemoteSelection { id: string; r: number; g: number; b: number }

/** What a scene definition returns. */
export interface SceneSetup {
  rig: Rig;
  /** World pixel shown at the viewport centre. */
  center: Pt;
  /** Zoom (screen px per world px). */
  scale: number;
  /** Viewport size in CSS px (default 800 × 600). */
  viewport?: [number, number];
  /** View face id (0 top, 2 front …). */
  face?: number;
  alwaysLabels?: boolean;
  selected?: string[];
  remote?: RemoteSelection[];
  effectFocus?: { members?: string[]; dimmed?: string[] };
  /** Active marquee in world px: [sx, sy, ex, ey]. */
  marquee?: [number, number, number, number];
  /** Elapsed time passed to `draw` (strobe / highlight phase). */
  elapsedMs?: number;
}

/** A named scene. */
export interface Scene { name: string; build: () => SceneSetup }

/** A scene resolved into the exact canvas calls. */
export interface BuiltScene {
  name: string;
  width: number;
  height: number;
  camera: { x: number; y: number; scale: number };
  face: number;
  alwaysLabels: boolean;
  fixturesJson: string;
  dmx: Uint8Array;
  selected: string[];
  remoteJson: string;
  effectFocusJson: string;
  marquee: [boolean, number, number, number, number];
  elapsedMs: number;
}

/** Resolves a scene into the values the page passes to `WasmCanvas`. */
export function buildScene(scene: Scene): BuiltScene {
  const s = scene.build();
  const [width, height] = s.viewport ?? [800, 600];
  return {
    name: scene.name,
    width,
    height,
    // screen = world · scale + cam → put `center` in the viewport middle.
    camera: { x: width / 2 - s.center[0] * s.scale, y: height / 2 - s.center[1] * s.scale, scale: s.scale },
    face: s.face ?? 0,
    alwaysLabels: s.alwaysLabels ?? false,
    fixturesJson: JSON.stringify(s.rig.fixtures),
    dmx: s.rig.dmx(),
    selected: s.selected ?? [],
    remoteJson: JSON.stringify(s.remote ?? []),
    effectFocusJson: JSON.stringify({ members: s.effectFocus?.members ?? [], dimmed: s.effectFocus?.dimmed ?? [] }),
    marquee: s.marquee ? [true, ...s.marquee] : [false, 0, 0, 0, 0],
    elapsedMs: s.elapsedMs ?? 1000,
  };
}

// ── Shared content ──────────────────────────────────────────────────────────

/** Content centre in world px. */
const C = 1500;

/** 8-slot colour wheel LUT (32 DMX values per slot). */
function wheelLut(): number[] {
  const slots: Rgb[] = [[255, 255, 255], [255, 0, 0], [255, 128, 0], [255, 255, 0], [0, 255, 0], [0, 255, 255], [0, 0, 255], [255, 0, 255]];
  const lut: number[] = [];
  for (let v = 0; v < 256; v++) lut.push(...slots[Math.floor(v / 32)]!);
  return lut;
}

/** Shutter LUT: 0–31 closed, 32–63 open, 64–127 2 Hz, 128–191 5 Hz, 192–255 10 Hz. */
function shutterLut(): number[] {
  const out: number[] = [];
  for (let v = 0; v < 256; v++) out.push(v < 32 ? -1 : v < 64 ? 0 : v < 128 ? 2 : v < 192 ? 5 : 10);
  return out;
}

/** RGB head with a shutter channel at the given DMX value. */
function strobeHead(rig: Rig, x: number, y: number, rgb: Rgb, shutter: number, name: string): FixtureData {
  const start = rig.alloc(4);
  rig.setRgb(start, rgb);
  rig.set(start + 3, shutter);
  return rig.photoHead(x, y, { colorChannels: rgbChannels(start), shutterChannels: [{ index: start + 3, freq: shutterLut() }] }, { name });
}

/** Simple two-lens SVG body (lens ids `lens1` / `lens2`), with a group transform and a bezier path. */
const SVG_TWO_LENS = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60">'
  + '<rect x="2" y="2" width="96" height="56" rx="8" fill="#303030"/>'
  + '<circle id="lens1" cx="28" cy="30" r="17"/>'
  + '<circle id="lens2" cx="72" cy="30" r="17" fill="#ff0000"/>'
  + '<g transform="rotate(8 50 30)"><path d="M10 52 C 30 44, 70 60, 90 52" fill="none" stroke="#ffffff"/></g>'
  + '</svg>';

/** Single-lens SVG body (one beam → round selection ring). */
const SVG_ONE_LENS = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">'
  + '<polygon points="20,1 39,20 20,39 1,20" fill="#404040"/>'
  + '<circle id="lens" cx="20" cy="20" r="11"/>'
  + '</svg>';

/** Ids of the main pieces of the mixed scene. */
interface MixedIds { heads: string[]; matrix: string; strip: string; kind: string; svg: string; rotated: string }

/**
 * Mixed scene: heads of several shapes, matrices, a strip, kind strips, an
 * SVG fixture and a dimmer head around the content centre, plus heads at the
 * world corners (visible when zoomed out).
 */
function mixedRig(rig: Rig): MixedIds {
  const heads: string[] = [];
  for (let i = 0; i < 6; i++) {
    heads.push(rig.rgbHead(C - 350 + i * 50, C - 200, hue(i / 6), { w: i % 2 ? 1.5 : 1, h: i % 3 ? 1 : 0.6, transform: rot(i * 25), name: `Spot ${i + 1}` }).id);
  }
  const matrix = rig.matrix(C - 180, C + 40, 8, 8, { name: 'Matrix 8×8' }).id;
  const rotated = rig.matrix(C + 150, C - 60, 32, 1, { cell: 12, transform: rot(-20), name: 'Bar 32' }).id;
  const strip = rig.kindStrip([[C + 40, C + 120], [C + 220, C + 220], [C + 360, C + 90]], 24, { name: 'LED Strip' }).id;
  const kind = rig.kindStrip([[C + 300, C - 260], [C + 300, C - 100]], 10, { emitterRadius: 5, name: 'Tube' }).id;
  const svg = rig.svgFixture(C - 300, C + 220, SVG_TWO_LENS, ['lens1', 'lens2'], [[0, 128, 255], [255, 200, 0]], { name: 'Wash Bar' }).id;
  const d = rig.alloc(1);
  rig.set(d, 180);
  rig.photoHead(C + 50, C - 200, { dimmerIndices: [d] }, { name: 'Dimmer' });
  // World corners and edge midpoints (only visible at low zoom).
  for (const [x, y] of [[100, 100], [2900, 100], [100, 2900], [2900, 2900], [1500, 100], [100, 1500]] as Pt[]) {
    rig.rgbHead(x, y, hue(x / 3000 + y / 6000), { w: 3, h: 3, name: `Corner ${x},${y}` });
  }
  return { heads, matrix, strip, kind, svg, rotated };
}

/** A mixed scene at one zoom level, centred near the content centre. */
function mixedAt(scale: number, center: Pt, extra: Partial<SceneSetup> = {}): () => SceneSetup {
  return () => {
    const rig = new Rig();
    const ids = mixedRig(rig);
    return { rig, center, scale, selected: [ids.matrix, ids.strip], ...extra };
  };
}

// ── Scene list ──────────────────────────────────────────────────────────────

/** All visual scenes (names are file names of the captures). */
export const SCENES: Scene[] = [
  {
    name: 'single-head-sizes',
    build: () => {
      const rig = new Rig();
      const sizes: [number, number][] = [[1, 1], [2, 1], [1, 2], [0.5, 0.5], [3, 1.5], [0.3, 2], [1.2, 0.4], [4, 4]];
      sizes.forEach(([w, h], i) => rig.rgbHead(C - 330 + (i % 4) * 200, C - 100 + Math.floor(i / 4) * 200, hue(i / 8), { w, h, fixtureLevel: i % 2 === 1 }));
      return { rig, center: [C, C], scale: 1 };
    },
  },
  {
    name: 'single-head-rotations',
    build: () => {
      const rig = new Rig();
      [0, 15, 30, 45, 60, 90, 135, 200].forEach((deg, i) => rig.rgbHead(C - 300 + (i % 4) * 200, C - 100 + Math.floor(i / 4) * 200, hue(i / 8 + 0.1), { w: 2.5, h: 1, transform: rot(deg) }));
      return { rig, center: [C, C], scale: 1.2 };
    },
  },
  {
    name: 'single-head-skew-collapsed',
    build: () => {
      const rig = new Rig();
      const mats: [number, number, number, number][] = [
        [1, 0, 0.5, 0.6], [0.8, 0.3, -0.2, 0.4], [1, 0, 0, 0.25], [0.3, 0, 0, 1],
        [0, 0, 0, 1], [1, 0, 0, 0], [0, 0, 0, 0], [0.7, 0.7, 0, 0.1],
      ];
      mats.forEach((m, i) => rig.rgbHead(C - 300 + (i % 4) * 200, C - 100 + Math.floor(i / 4) * 200, hue(i / 8 + 0.3), { w: 2, h: 1.5, transform: m }));
      // A multi-beam fixture collapsed and skewed too.
      rig.matrix(C - 300, C + 230, 4, 2, { transform: [1, 0, 0, 0.3] });
      rig.matrix(C + 100, C + 230, 4, 2, { transform: [0, 0, 0, 1] });
      return { rig, center: [C, C + 30], scale: 1 };
    },
  },
  {
    name: 'mirrored-transforms',
    build: () => {
      const rig = new Rig();
      // Mirrored matrices (det < 0, e.g. the bottom face): femtovg culls the fills' fans.
      const mats: [number, number, number, number][] = [[1, 0, 0, -1], [-1, 0, 0, 1], [0.8, 0.3, 0.3, -0.8], [-0.5, 0, 0, 0.9]];
      mats.forEach((m, i) => rig.rgbHead(C - 300 + i * 200, C - 120, hue(i / 4 + 0.2), { w: 2, h: 1.5, transform: m }));
      rig.matrix(C - 200, C + 120, 6, 3, { transform: [1, 0, 0, -1] });
      rig.matrix(C + 150, C + 120, 6, 3, { transform: [-0.9, 0.2, 0.2, 0.9] });
      return { rig, center: [C, C], scale: 1.3, selected: [] };
    },
  },
  {
    name: 'tiny-heads-zoom-0.25',
    build: () => {
      const rig = new Rig();
      // Far zoomed out: heads, matrices and strips shrink below a pixel.
      for (let r = 0; r < 20; r++) for (let c = 0; c < 30; c++) rig.rgbHead(C - 1400 + c * 60, C - 900 + r * 50, hue((c + r) / 50));
      for (let i = 0; i < 6; i++) rig.matrix(C - 1000 + i * 380, C + 500, 16, 8, { cell: 12 });
      for (let i = 0; i < 8; i++) rig.kindStrip([[C - 1300, C + 800 + i * 30], [C + 1300, C + 800 + i * 30]], 120, { name: `S${i}` });
      return { rig, center: [C, C], scale: 0.25 };
    },
  },
  {
    name: 'tiny-heads-zoom-0.12',
    build: () => {
      const rig = new Rig();
      for (let r = 0; r < 20; r++) for (let c = 0; c < 30; c++) rig.rgbHead(C - 1400 + c * 60, C - 900 + r * 50, hue((c + r) / 50), { w: 0.6, h: 0.6 });
      for (let i = 0; i < 6; i++) rig.matrix(C - 1000 + i * 380, C + 500, 16, 8, { cell: 12 });
      for (let i = 0; i < 14; i++) rig.kindStrip([[C - 1300, C + 760 + i * 12], [C + 1300, C + 760 + i * 12]], 170, { name: `S${i}` });
      return { rig, center: [C, C], scale: 0.12 };
    },
  },
  {
    name: 'matrix-8x8',
    build: () => {
      const rig = new Rig();
      rig.matrix(C - 160, C, 8, 8);
      rig.matrix(C + 160, C, 8, 8, { transform: rot(30), color: (c, r) => [c * 32, r * 32, 255 - c * 16] });
      return { rig, center: [C, C], scale: 1.4 };
    },
  },
  {
    name: 'strip-1x32',
    build: () => {
      const rig = new Rig();
      rig.matrix(C, C - 180, 32, 1, { cell: 18 });
      rig.matrix(C, C, 32, 1, { cell: 14, transform: rot(20) });
      rig.matrix(C - 330, C + 30, 1, 32, { cell: 9 });
      rig.matrix(C + 20, C + 210, 32, 1, { cell: 18, transform: [1, 0, 0.4, 0.5] });
      return { rig, center: [C, C], scale: 1 };
    },
  },
  {
    name: 'dense-grid-touching-rings',
    build: () => {
      const rig = new Rig();
      // Spacing 35 < ring outer diameter (2 · 19) → rings overlap their neighbours.
      for (let r = 0; r < 18; r++) for (let c = 0; c < 24; c++) rig.rgbHead(C - 400 + c * 35, C - 300 + r * 35, hue((c * 7 + r * 3) / 40));
      return { rig, center: [C, C], scale: 1 };
    },
  },
  {
    name: 'dense-grid-zoom-2',
    build: () => {
      const rig = new Rig();
      for (let r = 0; r < 12; r++) for (let c = 0; c < 12; c++) rig.rgbHead(C - 200 + c * 33, C - 200 + r * 33, hue((c + r * 12) / 144), { transform: rot((c + r) * 9) });
      return { rig, center: [C - 30, C - 40], scale: 2 };
    },
  },
  {
    name: 'depth-occlusion',
    build: () => {
      const rig = new Rig();
      // Far heads under a near matrix (body dimmed, light not); equal depth pair keeps payload order.
      for (let i = 0; i < 5; i++) rig.rgbHead(C - 160 + i * 60, C, hue(i / 5), { w: 1.5, h: 1.5, depth: 2 });
      rig.matrix(C - 20, C + 10, 8, 4, { depth: -1 });
      rig.matrix(C + 230, C - 120, 4, 4, { depth: 1, transform: rot(10) });
      rig.rgbHead(C + 230, C - 120, [255, 255, 255], { w: 2, h: 2, depth: -2 });
      rig.rgbHead(C - 200, C + 180, [255, 0, 0], { w: 2, h: 2, depth: 0 });
      rig.rgbHead(C - 180, C + 190, [0, 0, 255], { w: 2, h: 2, depth: 0 });
      rig.kindStrip([[C + 120, C + 150], [C + 330, C + 150]], 8, { depth: 3 });
      rig.rgbHead(C + 220, C + 150, [0, 255, 0], { w: 1.5, h: 1.5, depth: -3 });
      return { rig, center: [C, C], scale: 1.3, selected: [] };
    },
  },
  {
    name: 'dimmer-only-and-indices',
    build: () => {
      const rig = new Rig();
      // Dimmer-only (no colour source → white), legacy dimmerIndex, multiplied dimmerIndices, RGB+dimmer.
      [255, 128, 40, 0].forEach((v, i) => {
        const d = rig.alloc(1);
        rig.set(d, v);
        rig.photoHead(C - 300 + i * 120, C - 120, { dimmerIndices: [d] }, { w: 1.5, h: 1.5 });
      });
      [255, 100].forEach((v, i) => {
        const d = rig.alloc(1);
        rig.set(d, v);
        rig.photoHead(C + 180 + i * 120, C - 120, { dimmerIndex: d }, { w: 1.5, h: 1.5 });
      });
      [[255, 128], [128, 128], [200, 0]].forEach(([a, b], i) => {
        const start = rig.alloc(5);
        rig.setRgb(start, [255, 160, 40]);
        rig.set(start + 3, a!);
        rig.set(start + 4, b!);
        rig.photoHead(C - 300 + i * 120, C + 80, { colorChannels: rgbChannels(start), dimmerIndices: [start + 3, start + 4] }, { w: 1.5, h: 1.5 });
      });
      // Amber + white colour channels added into the mix.
      const s = rig.alloc(2);
      rig.set(s, 200);
      rig.set(s + 1, 90);
      rig.photoHead(C + 120, C + 80, { colorChannels: [{ index: s, r: 255, g: 191, b: 0 }, { index: s + 1, r: 255, g: 255, b: 255 }] }, { w: 1.5, h: 1.5 });
      // Beam pointing past the buffer end (missing → 0 for colour, 255 for legacy dimmer).
      rig.photoHead(C + 260, C + 80, { colorChannels: [{ index: 1_000_000, r: 255, g: 0, b: 0 }] }, { w: 1.5, h: 1.5 });
      return { rig, center: [C, C], scale: 1.2 };
    },
  },
  {
    name: 'colour-wheel-lut',
    build: () => {
      const rig = new Rig();
      [0, 40, 70, 100, 130, 170, 200, 250].forEach((v, i) => {
        const w = rig.alloc(1);
        rig.set(w, v);
        rig.photoHead(C - 300 + (i % 4) * 200, C - 100 + Math.floor(i / 4) * 200, { colorLuts: [{ index: w, lut: wheelLut() }] }, { w: 2, h: 2 });
      });
      // Wheel + RGB add up (clamped), wheel + dimmer.
      const s = rig.alloc(5);
      rig.setRgb(s, [0, 0, 200]);
      rig.set(s + 3, 40);
      rig.set(s + 4, 90);
      rig.photoHead(C - 100, C + 250, { colorChannels: rgbChannels(s), colorLuts: [{ index: s + 3, lut: wheelLut() }], dimmerIndices: [s + 4] }, { w: 2, h: 2 });
      return { rig, center: [C, C + 30], scale: 1 };
    },
  },
  ...[130, 380].map((t): Scene => ({
    name: `shutter-strobe-t${t}`,
    build: () => {
      const rig = new Rig();
      [10, 50, 100, 150, 220].forEach((v, i) => strobeHead(rig, C - 300 + i * 150, C, hue(i / 5), v, `Shutter ${v}`));
      // A strobing matrix: one shutter channel on every beam.
      const sh = rig.alloc(1);
      rig.set(sh, 100);
      const m = rig.matrix(C, C + 180, 8, 2);
      m.beams!.forEach(b => { b.shutterChannels = [{ index: sh, freq: shutterLut() }]; });
      return { rig, center: [C, C + 60], scale: 1, elapsedMs: t };
    },
  })),
  {
    name: 'kind-strips-crossing',
    build: () => {
      const rig = new Rig();
      const a = rig.kindStrip([[C - 300, C - 150], [C + 300, C + 150]], 30, { depth: 1 });
      const b = rig.kindStrip([[C - 300, C + 150], [C - 50, C - 50], [C + 300, C - 150]], 30, { emittersPerPixel: 2, emitterRadius: 3, depth: 0 });
      return { rig, center: [C, C], scale: 1.2, selected: [b.id], remote: [{ id: a.id, r: 60, g: 200, b: 255 }] };
    },
  },
  {
    name: 'kind-primitives',
    build: () => {
      const rig = new Rig();
      const s = rig.alloc(9);
      rig.setRgb(s, [255, 40, 40]);
      rig.setRgb(s + 3, [40, 255, 120]);
      rig.setRgb(s + 6, [80, 120, 255]);
      const dots = samplePolyline([[C - 250, C + 120], [C + 250, C + 120]], 6);
      rig.kind([
        { type: 'polygon', points: [[C - 300, C - 200], [C - 150, C - 230], [C - 120, C - 80], [C - 280, C - 60]], style: { fill: [60, 60, 70, 255], stroke: [200, 200, 200, 255] } },
        { type: 'circle', center: [C, C - 140], radius: 60, style: { fill: [30, 30, 30, 200], stroke: [255, 255, 255, 120] } },
        { type: 'rect', rect: [C + 120, C - 210, 160, 120], radius: 14, style: { fill: [50, 40, 30, 255] } },
        { type: 'rect', rect: [C + 120, C - 40, 160, 60], style: { stroke: [255, 255, 255, 200] } },
        { type: 'polyline', points: [[C - 250, C + 40], [C - 150, C + 10], [C - 60, C + 60]], closed: true, width: 4 },
        { type: 'polyline', points: [[C + 20, C + 30], [C + 20.2, C + 30.1]], width: 10, style: { stroke: [120, 120, 255, 255] } },
        { type: 'polyline', points: [[C - 250, C + 120], [C + 250, C + 120]], width: 5 },
      ], [
        { id: '1', localX: 0, localY: 0, colorChannels: rgbChannels(s), emitters: dots.slice(0, 2), emitterRadius: 6 },
        { id: '2', localX: 0, localY: 0, colorChannels: rgbChannels(s + 3), emitters: dots.slice(2, 4) },
        { id: '3', localX: 0, localY: 0, colorChannels: rgbChannels(s + 6), emitters: dots.slice(4, 6), emitterRadius: 2 },
      ], [], { name: 'Primitives' });
      return { rig, center: [C, C - 40], scale: 1.1 };
    },
  },
  {
    name: 'kind-edit-mode-handles',
    build: () => {
      const rig = new Rig();
      const pts: Pt[] = [[C - 250, C + 60], [C - 80, C - 120], [C + 100, C + 80], [C + 260, C - 60]];
      const edit = rig.kindStrip(pts, 20, { editMode: true, focusedHandle: 'v2' });
      edit.handles!.push({ id: 'rot', x: C + 300, y: C - 140, role: 'rotate' });
      const sel = rig.kindStrip([[C - 200, C + 200], [C + 200, C + 200]], 12, { focusedHandle: 'anchor' });
      // Not selected, not in edit mode: no handles drawn.
      rig.kindStrip([[C - 200, C + 260], [C + 200, C + 260]], 12);
      // Kind fixture without a body (emitters only): AABB selection outline.
      const s = rig.alloc(3);
      rig.setRgb(s, [255, 255, 255]);
      const bare = rig.kind([], [{ id: '1', localX: 0, localY: 0, colorChannels: rgbChannels(s), emitters: [[C + 300, C + 200], [C + 330, C + 230], [C + 360, C + 200]] }], [], {});
      return { rig, center: [C + 30, C + 60], scale: 1.1, selected: [edit.id, sel.id, bare.id] };
    },
  },
  {
    name: 'svg-fixtures',
    build: () => {
      const rig = new Rig();
      const a = rig.svgFixture(C - 220, C - 80, SVG_TWO_LENS, ['lens1', 'lens2'], [[255, 0, 128], [0, 255, 200]], { w: 4, h: 2.4 });
      rig.svgFixture(C + 200, C - 80, SVG_TWO_LENS, ['lens1', 'lens2'], [[255, 255, 255], [20, 20, 255]], { w: 3, h: 1.8, transform: rot(25) });
      const c = rig.svgFixture(C - 200, C + 160, SVG_ONE_LENS, ['lens'], [[255, 140, 0]], { w: 2, h: 2 });
      // Unmapped element id → its own fill; skewed.
      rig.svgFixture(C + 180, C + 160, SVG_ONE_LENS, ['nope'], [[0, 255, 0]], { w: 2, h: 2, transform: [1, 0, 0.5, 0.7] });
      return { rig, center: [C, C + 30], scale: 1.2, selected: [a.id, c.id] };
    },
  },
  {
    name: 'selection-remote-effect',
    build: () => {
      const rig = new Rig();
      const ids = mixedRig(rig);
      return {
        rig, center: [C, C], scale: 1,
        selected: [ids.heads[0]!, ids.heads[1]!, ids.matrix, ids.svg, ids.strip],
        remote: [{ id: ids.heads[2]!, r: 0, g: 200, b: 255 }, { id: ids.rotated, r: 255, g: 60, b: 200 }, { id: ids.kind, r: 120, g: 255, b: 80 }],
      };
    },
  },
  {
    name: 'effect-focus',
    build: () => {
      const rig = new Rig();
      const ids = mixedRig(rig);
      return {
        rig, center: [C, C], scale: 1,
        selected: [ids.heads[0]!, ids.heads[3]!, ids.rotated],
        effectFocus: { members: [ids.heads[0]!, ids.matrix, ids.strip], dimmed: [ids.heads[3]!, ids.rotated, ids.kind] },
      };
    },
  },
  {
    name: 'muted-with-labels',
    build: () => {
      const rig = new Rig();
      rig.rgbHead(C - 250, C - 100, [255, 0, 0], { w: 2, h: 2, muted: true, name: 'Muted spot' });
      rig.rgbHead(C - 100, C - 100, [255, 0, 0], { w: 2, h: 2, name: 'Normal spot' });
      rig.matrix(C + 150, C - 100, 6, 3, { muted: true, name: 'Muted matrix' });
      rig.kindStrip([[C - 280, C + 120], [C + 0, C + 120]], 10, { muted: true, name: 'Muted strip' });
      rig.svgFixture(C + 180, C + 120, SVG_TWO_LENS, ['lens1', 'lens2'], [[255, 255, 0], [0, 255, 255]], { muted: true, name: 'Muted svg' });
      return { rig, center: [C, C], scale: 1, alwaysLabels: true };
    },
  },
  ...[130, 380].map((t): Scene => ({
    name: `highlighted-t${t}`,
    build: () => {
      const rig = new Rig();
      rig.rgbHead(C - 250, C, [0, 0, 255], { w: 2, h: 2, highlighted: true });
      rig.rgbHead(C - 120, C, [0, 0, 255], { w: 2, h: 2 });
      rig.matrix(C + 60, C, 6, 3, { highlighted: true });
      rig.kindStrip([[C - 250, C + 150], [C + 250, C + 150]], 12, { highlighted: true });
      rig.svgFixture(C + 250, C - 120, SVG_ONE_LENS, ['lens'], [[255, 0, 0]], { highlighted: true });
      return { rig, center: [C, C + 30], scale: 1, elapsedMs: t };
    },
  })),
  {
    name: 'pick-marks',
    build: () => {
      const rig = new Rig();
      (['available', 'taken', 'current', 'none'] as const).forEach((mark, i) => {
        rig.rgbHead(C - 300 + i * 200, C - 150, hue(i / 4), { w: 1.5, h: 1.5, mark });
        rig.matrix(C - 300 + i * 200, C + 20, 4, 3, { mark, transform: rot(i * 10) });
        rig.svgFixture(C - 300 + i * 200, C + 190, SVG_TWO_LENS, ['lens1', 'lens2'], [[255, 255, 255], [255, 0, 0]], { mark });
      });
      return { rig, center: [C, C + 20], scale: 1 };
    },
  },
  {
    name: 'labels-zoomed',
    build: () => {
      const rig = new Rig();
      rig.rgbHead(C - 120, C - 60, [255, 0, 0], { name: 'Front Wash Left' });
      rig.rgbHead(C + 20, C - 60, [0, 255, 0], { w: 2, h: 0.5, name: 'Ü' });
      rig.matrix(C - 60, C + 60, 6, 2, { name: 'Matrix with a rather long name 123' });
      rig.kindStrip([[C + 60, C + 40], [C + 160, C + 100]], 6, { name: 'Strip' });
      rig.svgFixture(C + 110, C - 70, SVG_ONE_LENS, ['lens'], [[0, 128, 255]], { name: 'SVG' });
      return { rig, center: [C, C], scale: 2.5 };
    },
  },
  {
    name: 'labels-always-low-zoom',
    build: () => {
      const rig = new Rig();
      mixedRig(rig);
      return { rig, center: [C, C], scale: 0.3, alwaysLabels: true };
    },
  },
  { name: 'mixed-zoom-0.08', build: mixedAt(0.08, [C, C]) },
  { name: 'mixed-zoom-0.3', build: mixedAt(0.3, [C, C]) },
  { name: 'mixed-zoom-0.6-grid', build: mixedAt(0.6, [C, C]) },
  { name: 'mixed-zoom-1', build: mixedAt(1, [C, C]) },
  { name: 'mixed-zoom-2.5', build: mixedAt(2.5, [C - 150, C + 40]) },
  { name: 'mixed-zoom-8', build: mixedAt(8, [C - 200, C + 20]) },
  { name: 'mixed-zoom-8-strip', build: mixedAt(8, [C + 220, C + 205]) },
  {
    name: 'side-face-ground-line',
    build: () => {
      const rig = new Rig();
      // Fixtures above the floor (world y < 0 ↔ height); the ground is world y = 0.
      rig.matrix(400, -150, 8, 2, { transform: [1, 0, 0, 0.3] });
      rig.rgbHead(250, -60, [255, 255, 0], { w: 1.5, h: 1.5, transform: [1, 0, 0, 0.5] });
      rig.kindStrip([[200, -10], [600, -10]], 16);
      return { rig, center: [400, -100], scale: 1, face: 2 };
    },
  },
  {
    name: 'marquee-active',
    build: mixedAt(1, [C, C], { marquee: [C - 260, C - 160, C + 120, C + 140] }),
  },
  {
    name: 'marquee-reversed-zoom-2.5',
    build: mixedAt(2.5, [C - 150, C + 40], { marquee: [C - 100, C + 120, C - 220, C - 20] }),
  },
  {
    name: 'wide-viewport-mixed',
    build: mixedAt(0.7, [C, C], { viewport: [1280, 720] }),
  },
];
