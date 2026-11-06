/**
 * View cube (view faces plan, Phase 6): CSS-3D geometry (each face turns to
 * the viewer upright, with the same "up" as the 2D canvas in that face),
 * short-way turns, pointer tilt, and the component (click → select,
 * current face highlighted).
 */
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { VIEW_FACES, type ViewFace } from '~/utils/views/view-faces';
import ViewCube from './ViewCube.vue';
import {
  FACE_PLACEMENT,
  FACE_ROTATION,
  MAX_TILT_DEG,
  nearestAngle,
  nextRotation,
  pointerTilt,
} from './view-cube-geometry';

// ── Minimal CSS rotation math (CSS axes: x right, y down, z to the viewer) ──

type V3 = [number, number, number];
const rad = (d: number) => (d * Math.PI) / 180;

/** CSS rotateX(a) applied to a vector. */
function rotX(a: number, [x, y, z]: V3): V3 {
  const c = Math.cos(rad(a));
  const s = Math.sin(rad(a));
  return [x, y * c - z * s, y * s + z * c];
}

/** CSS rotateY(a) applied to a vector. */
function rotY(a: number, [x, y, z]: V3): V3 {
  const c = Math.cos(rad(a));
  const s = Math.sin(rad(a));
  return [x * c + z * s, y, -x * s + z * c];
}

/** Applies a placement string (`rotateX(..deg)` / `rotateY(..deg)`) to a vector. */
function place(t: string, v: V3): V3 {
  const m = /rotate([XY])\((-?\d+)deg\)/.exec(t)!;
  return m[1] === 'X' ? rotX(Number(m[2]), v) : rotY(Number(m[2]), v);
}

/** Face-local vector → screen after placement and the cube turn of `current`. */
function toScreen(face: ViewFace, current: ViewFace, v: V3): V3 {
  const r = FACE_ROTATION[current];
  return rotX(r.x, rotY(r.y, place(FACE_PLACEMENT[face], v)));
}

const round = (v: V3) => v.map(n => Math.round(n * 1e6) / 1e6 + 0) as V3;

describe('view cube geometry', () => {
  it.each(VIEW_FACES)('turns %s to the viewer with its label upright', (face) => {
    // Normal (+z local) points at the viewer, local up (−y) stays up.
    expect(round(toScreen(face, face, [0, 0, 1]))).toEqual([0, 0, 1]);
    expect(round(toScreen(face, face, [0, -1, 0]))).toEqual([0, -1, 0]);
    expect(round(toScreen(face, face, [1, 0, 0]))).toEqual([1, 0, 0]);
  });

  it('matches the canvas axes: neighbors sit where the 2D face puts them', () => {
    // In top, v = y runs down: BACK above, FRONT below, RIGHT to the right.
    expect(round(toScreen('back', 'top', [0, 0, 1]))).toEqual([0, -1, 0]);
    expect(round(toScreen('front', 'top', [0, 0, 1]))).toEqual([0, 1, 0]);
    expect(round(toScreen('right', 'top', [0, 0, 1]))).toEqual([1, 0, 0]);
    // In front, height is up and x right.
    expect(round(toScreen('top', 'front', [0, 0, 1]))).toEqual([0, -1, 0]);
    expect(round(toScreen('right', 'front', [0, 0, 1]))).toEqual([1, 0, 0]);
    // In right, u = 1 − y: the BACK face is on the right.
    expect(round(toScreen('back', 'right', [0, 0, 1]))).toEqual([1, 0, 0]);
    // In bottom, v = 1 − y: FRONT is above.
    expect(round(toScreen('front', 'bottom', [0, 0, 1]))).toEqual([0, -1, 0]);
  });

  it('turns the short way round', () => {
    expect(nearestAngle(-90, 180)).toBe(-180);
    expect(nearestAngle(270, 0)).toBe(360);
    expect(nextRotation({ x: 0, y: -90 }, 'back')).toEqual({ x: 0, y: -180 });
    expect(nextRotation({ x: 0, y: 180 }, 'left')).toEqual({ x: 0, y: 90 });
  });

  it('leans toward the pointer and clamps at the zone edge', () => {
    expect(pointerTilt(0, 0, 32)).toEqual({ x: 0, y: 0 });
    // Pointer above → upper neighbor in (negative rotateX).
    expect(pointerTilt(0, -32, 32).x).toBe(-MAX_TILT_DEG);
    // Pointer right → right neighbor in (negative rotateY).
    expect(pointerTilt(64, 0, 32).y).toBe(-MAX_TILT_DEG);
  });
});

describe('ViewCube', () => {
  it('renders six labeled faces and highlights the current one', () => {
    const w = mount(ViewCube, { props: { face: 'front' } });
    const faces = w.findAll('[data-face]');
    expect(faces.map(f => f.text())).toEqual(['TOP', 'BOTTOM', 'FRONT', 'BACK', 'LEFT', 'RIGHT']);
    expect(w.find('[data-face="front"]').attributes('aria-pressed')).toBe('true');
    expect(w.find('[data-face="top"]').attributes('aria-pressed')).toBe('false');
    // Floating overlay: clicks must not close the properties panel.
    expect(w.find('[data-view-cube]').attributes()).toHaveProperty('data-overlay-root');
  });

  it('emits select on a face click, not for the current face', async () => {
    const w = mount(ViewCube, { props: { face: 'top' } });
    await w.find('[data-face="right"]').trigger('click');
    await w.find('[data-face="top"]').trigger('click');
    expect(w.emitted('select')).toEqual([['right']]);
  });

  it('turns the cube to a new face', async () => {
    const w = mount(ViewCube, { props: { face: 'top' } });
    const body = () => w.find('[data-view-cube-body]').attributes('style') ?? '';
    expect(body()).toContain('rotateX(-90deg) rotateY(0deg)');
    await w.setProps({ face: 'right' });
    expect(body()).toContain('rotateX(0deg) rotateY(-90deg)');
  });
});
