/**
 * Presets of the motion easing curve (Motion tab, under "More"): where the
 * front is at which time of the segment. Linear / Ease in / Ease out / Ease
 * in-out keep using the `easing` enum (no curve stored, exactly as before);
 * Hold, Ping-pong and Steps store a drawn curve. A curve that matches no
 * preset is "Custom" (same preset-matching pattern as the envelope and noise
 * presets). Pure functions only, unit-tested.
 */
import { easeProgress } from '~/components/engine/canvas-tools/glyph-geometry';
import { cleanCurve, usesCurve } from '~/utils/effects/motion-features';
import type { CurvePoint, Easing, MotionSegment } from '~/utils/effects/types';

/** One easing preset: an enum easing or a drawn curve. */
export interface EasingPreset {
  id: string;
  label: string;
  /** Enum presets: stored as `easing`, no curve. */
  easing?: Easing;
  /** Curve presets: stored as `curve` (x = time, y = front position). */
  points?: CurvePoint[];
}

/** Id shown when a drawn curve matches no preset. */
export const CUSTOM_EASING_ID = 'custom';

/** Points of the editor's handles for an enum easing (5 samples for the eased ones). */
function enumPoints(easing: Easing): CurvePoint[] {
  if (easing === 'linear') return [{ pos: 0, value: 0 }, { pos: 1, value: 1 }];
  return [0, 0.25, 0.5, 0.75, 1].map(t => ({ pos: t, value: easeProgress(easing, t) }));
}

/** Built-in presets in select order. */
export const EASING_PRESETS: readonly EasingPreset[] = [
  { id: 'linear', label: 'Linear', easing: 'linear' },
  { id: 'ease-in', label: 'Ease in', easing: 'ease-in' },
  { id: 'ease-out', label: 'Ease out', easing: 'ease-out' },
  { id: 'ease-in-out', label: 'Ease in-out', easing: 'ease-in-out' },
  // Front goes out in 60 % of the time and waits there.
  { id: 'hold', label: 'Hold', points: [{ pos: 0, value: 0 }, { pos: 0.6, value: 1 }, { pos: 1, value: 1 }] },
  // Out and back again.
  { id: 'ping-pong', label: 'Ping-pong', points: [{ pos: 0, value: 0 }, { pos: 0.5, value: 1 }, { pos: 1, value: 0 }] },
  // Four levels with jumps one editor spacing (0.01) wide: crisp in the 256-entry LUT.
  {
    id: 'steps',
    label: 'Steps',
    points: [
      { pos: 0, value: 0 }, { pos: 0.24, value: 0 },
      { pos: 0.25, value: 1 / 3 }, { pos: 0.49, value: 1 / 3 },
      { pos: 0.5, value: 2 / 3 }, { pos: 0.74, value: 2 / 3 },
      { pos: 0.75, value: 1 }, { pos: 1, value: 1 },
    ],
  },
];

/** Options of the preset select (Custom only while it is the current value). */
export function easingOptions(current: string): { value: string; label: string }[] {
  const options = EASING_PRESETS.map(p => ({ value: p.id, label: p.label }));
  return current === CUSTOM_EASING_ID ? [...options, { value: CUSTOM_EASING_ID, label: 'Custom' }] : options;
}

/** Tolerance of the curve preset match. */
const MATCH_EPSILON = 0.005;

/** True when two point lists are equal within the tolerance. */
function samePoints(a: readonly CurvePoint[], b: readonly CurvePoint[]): boolean {
  return a.length === b.length && a.every((p, i) => Math.abs(p.pos - b[i]!.pos) <= MATCH_EPSILON && Math.abs(p.value - b[i]!.value) <= MATCH_EPSILON);
}

/** Preset id of a segment's easing: its enum, a matching curve preset, or Custom. */
export function easingPresetId(seg: Pick<MotionSegment, 'kind' | 'easing' | 'curve'>): string {
  if (!usesCurve(seg)) return seg.easing;
  const pts = cleanCurve(seg.curve!);
  return EASING_PRESETS.find(p => p.points && samePoints(p.points, pts))?.id ?? CUSTOM_EASING_ID;
}

/** The patch a preset applies (enum presets drop the curve; Custom changes nothing). */
export function applyEasingPreset(id: string): Partial<MotionSegment> | null {
  const preset = EASING_PRESETS.find(p => p.id === id);
  if (!preset) return null;
  if (preset.easing) return { easing: preset.easing, curve: undefined };
  return { easing: 'linear', curve: preset.points!.map(p => ({ ...p })) };
}

/** Points the curve editor shows: the drawn curve, else the enum easing sampled. */
export function editorPoints(seg: Pick<MotionSegment, 'kind' | 'easing' | 'curve'>): CurvePoint[] {
  return usesCurve(seg) ? cleanCurve(seg.curve!) : enumPoints(seg.easing);
}
