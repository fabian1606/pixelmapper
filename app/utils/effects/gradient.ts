/**
 * Step gradients (effect-editor plan §4.6, approved UX S-B / O-B+C):
 * pure edits of `Effect.gradients`. A gradient lives on one step of the
 * effect and covers the fixtures selected when it was drawn; its stops hold
 * values per channel type. `gradient-bake.ts` turns it into step values.
 *
 * Undo note for the UI: adding or removing a gradient changes the channels'
 * step values (baked / solid), so commit it as one `CompositeCommand` of
 * `SetEffect` + a channel snapshot (`SetChannelValuesCommand`), captured
 * after the bake. Moving the line or stops only needs `SetEffect`.
 */
import { CHANNEL_CATEGORIES } from '~/utils/engine/channel-categories';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Effect, GradientStop, StepGradient, StopValues, Vec2 } from './types';
import { withFace } from '~/utils/views/bound-views';
import type { ViewFace } from '~/utils/views/view-faces';

// ── Channel types ────────────────────────────────────────────────────────────

/** Channel types of a category (empty for unknown categories). */
export function categoryTypes(category: Effect['category']): readonly string[] {
  return CHANNEL_CATEGORIES.find(c => c.id === category)?.types ?? [];
}

/** Types set to full by the "white" end stop of a one-step gradient. */
export const WHITE_STOP_TYPES: readonly string[] = ['RED', 'GREEN', 'BLUE', 'DIMMER'];

/** Types that jump to the nearest stop instead of blending (wheel slots, presets). */
export const STEPPED_TYPES: ReadonlySet<string> = new Set(['COLOR_WHEEL', 'COLOR_PRESET']);

// ── Reading step values ──────────────────────────────────────────────────────

/** Step value `i` of a chaser, padded with the last value like the engine. */
function stepValue(values: readonly number[], i: number): number {
  return values[Math.min(i, values.length - 1)] ?? 0;
}

/**
 * Values of step `stepIndex` per channel type of the category: for each
 * type, the first channel of that type among `fixtureIds` (fixture order).
 */
export function stepStopValues(
  fixtures: readonly Fixture[],
  fixtureIds: readonly (string | number)[],
  category: Effect['category'],
  stepIndex: number,
): StopValues {
  const types = new Set(categoryTypes(category));
  const ids = new Set(fixtureIds.map(String));
  const out: StopValues = {};
  for (const f of fixtures) {
    if (!ids.has(String(f.id))) continue;
    for (const ch of f.channels) {
      if (!types.has(ch.type) || out[ch.type] !== undefined) continue;
      out[ch.type] = stepValue(ch.chaserConfig.stepValues, stepIndex);
    }
  }
  return out;
}

/** Steps count of the effect's chaser (first category channel of its fixtures; 1 if none). */
function stepsCountOf(fixtures: readonly Fixture[], fixtureIds: readonly (string | number)[], category: Effect['category']): number {
  const types = new Set(categoryTypes(category));
  const ids = new Set(fixtureIds.map(String));
  for (const f of fixtures) {
    if (!ids.has(String(f.id))) continue;
    const ch = f.channels.find(c => types.has(c.type));
    if (ch) return Math.max(1, ch.chaserConfig.stepsCount);
  }
  return 1;
}

// ── Lookup ───────────────────────────────────────────────────────────────────

/** The gradient of a step (undefined = solid step). */
export function getStepGradient(effect: Effect, stepIndex: number): StepGradient | undefined {
  return effect.gradients?.find(g => g.stepIndex === stepIndex);
}

/** Effect with `gradient` replacing the one of its step (or added). */
export function setStepGradient(effect: Effect, gradient: StepGradient): Effect {
  const rest = (effect.gradients ?? []).filter(g => g.stepIndex !== gradient.stepIndex);
  return { ...effect, gradients: [...rest, gradient].sort((a, b) => a.stepIndex - b.stepIndex) };
}

/** Effect without the gradient of a step (`gradients` dropped when empty). */
export function removeStepGradient(effect: Effect, stepIndex: number): Effect {
  if (!getStepGradient(effect, stepIndex)) return effect;
  const rest = (effect.gradients ?? []).filter(g => g.stepIndex !== stepIndex);
  const { gradients: _g, ...base } = effect;
  return rest.length ? { ...base, gradients: rest } : base;
}

// ── Creation and the line ────────────────────────────────────────────────────

/** Arguments of the Gradient tool drag. */
export interface GradientDrag {
  stepIndex: number;
  from: Vec2;
  to: Vec2;
  /** The selected fixtures (the gradient covers them). */
  fixtureIds: readonly (string | number)[];
  /** All fixtures (step values are read from them). */
  fixtures: readonly Fixture[];
  /** View face the line is drawn in (the gradient's `view`); default top. */
  face?: ViewFace;
}

/**
 * New gradient of a first drag: current step's values → next step's values
 * (the next step's first stop when it is a gradient itself); with a single
 * step the end is white (RGB / dimmer full, other types as the start).
 */
export function createStepGradient(effect: Effect, drag: GradientDrag): StepGradient {
  const { stepIndex, fixtures, fixtureIds } = drag;
  const start = stepStopValues(fixtures, fixtureIds, effect.category, stepIndex);
  const count = stepsCountOf(fixtures, fixtureIds, effect.category);
  let end: StopValues;
  if (count > 1) {
    const next = (stepIndex + 1) % count;
    end = { ...(getStepGradient(effect, next)?.stops[0]?.values ?? stepStopValues(fixtures, fixtureIds, effect.category, next)) };
  }
  else {
    end = { ...start };
    for (const t of WHITE_STOP_TYPES) if (t in end) end[t] = 255;
  }
  // The gradient computes in the face it was drawn in (view per element).
  return withFace<StepGradient>({
    stepIndex,
    from: { ...drag.from },
    to: { ...drag.to },
    stops: [{ pos: 0, values: start }, { pos: 1, values: end }],
    fixtureIds: [...fixtureIds],
  }, drag.face);
}

/** Moves the line of a gradient, keeping its stops. */
export function moveGradientLine(gradient: StepGradient, from: Vec2, to: Vec2): StepGradient {
  return { ...gradient, from: { ...from }, to: { ...to } };
}

/**
 * The Gradient tool drag on a step: creates the gradient on a solid step;
 * on a gradient step it only moves the line (stops and fixtures kept). A
 * line redrawn in another view face moves the gradient into that face (the
 * new points only make sense in the face they were drawn in).
 */
export function dragStepGradient(effect: Effect, drag: GradientDrag): Effect {
  const existing = getStepGradient(effect, drag.stepIndex);
  return setStepGradient(effect, existing ? withFace(moveGradientLine(existing, drag.from, drag.to), drag.face) : createStepGradient(effect, drag));
}

// ── Stops ────────────────────────────────────────────────────────────────────

/** Stops sorted by position (stable). */
function sortStops(stops: readonly GradientStop[]): GradientStop[] {
  return [...stops].sort((a, b) => a.pos - b.pos);
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * Values at `t` (0–1): linear between the neighbouring stops per type
 * (only stops that carry the type), constant beyond the ends; stepped types
 * take the nearest stop.
 */
export function interpolateStops(stops: readonly GradientStop[], t: number): StopValues {
  const sorted = sortStops(stops);
  const types = new Set(sorted.flatMap(s => Object.keys(s.values)));
  const out: StopValues = {};
  for (const type of types) {
    const pts = sorted.filter(s => typeof s.values[type] === 'number');
    if (pts.length === 0) continue;
    out[type] = STEPPED_TYPES.has(type) ? nearest(pts, t, type) : blend(pts, t, type);
  }
  return out;
}

/** Linear value of `type` at `t` among sorted stops carrying it. */
function blend(pts: readonly GradientStop[], t: number, type: string): number {
  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  if (t <= first.pos) return first.values[type]!;
  if (t >= last.pos) return last.values[type]!;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    if (t <= b.pos) {
      const span = b.pos - a.pos;
      const k = span > 0 ? (t - a.pos) / span : 1;
      return a.values[type]! + (b.values[type]! - a.values[type]!) * k;
    }
  }
  return last.values[type]!;
}

/** Value of `type` of the stop nearest to `t`. */
function nearest(pts: readonly GradientStop[], t: number, type: string): number {
  let best = pts[0]!;
  for (const p of pts) if (Math.abs(p.pos - t) < Math.abs(best.pos - t)) best = p;
  return best.values[type]!;
}

/** Result of a stop edit: the gradient and the index of the edited stop after sorting. */
export interface StopEdit {
  gradient: StepGradient;
  index: number;
}

/** Adds a stop at `pos` (double-click on the line); values default to the blend there. */
export function addGradientStop(gradient: StepGradient, pos: number, values?: StopValues): StopEdit {
  const stop: GradientStop = { pos: clamp01(pos), values: { ...(values ?? interpolateStops(gradient.stops, clamp01(pos))) } };
  const stops = sortStops([...gradient.stops, stop]);
  return { gradient: { ...gradient, stops }, index: stops.indexOf(stop) };
}

/** Moves stop `index` to `pos` (re-sorted; the result's index follows it). */
export function moveGradientStop(gradient: StepGradient, index: number, pos: number): StopEdit {
  const target = gradient.stops[index];
  if (!target) return { gradient, index };
  const moved: GradientStop = { ...target, pos: clamp01(pos) };
  const stops = sortStops(gradient.stops.map((s, i) => (i === index ? moved : s)));
  return { gradient: { ...gradient, stops }, index: stops.indexOf(moved) };
}

/** Merges `patch` into the values of stop `index` (color wheel of the selected stop). */
export function setGradientStopValues(gradient: StepGradient, index: number, patch: StopValues): StepGradient {
  if (!gradient.stops[index]) return gradient;
  return { ...gradient, stops: gradient.stops.map((s, i) => (i === index ? { ...s, values: { ...s.values, ...patch } } : s)) };
}

/** Result of an edit that may turn the step solid again. */
export interface SolidResult {
  effect: Effect;
  /** Values to write into the step (solid again), null while still a gradient. */
  solid: StopValues | null;
}

/**
 * Deletes stop `index` of a step's gradient (Backspace). With one stop left
 * the step is solid again: the gradient is removed and `solid` holds the
 * remaining stop's values (write them with `writeStepValues`).
 */
export function deleteGradientStop(effect: Effect, stepIndex: number, index: number): SolidResult {
  const g = getStepGradient(effect, stepIndex);
  if (!g || !g.stops[index]) return { effect, solid: null };
  const stops = g.stops.filter((_, i) => i !== index);
  if (stops.length <= 1) {
    return { effect: removeStepGradient(effect, stepIndex), solid: { ...(stops[0]?.values ?? g.stops[index]!.values) } };
  }
  return { effect: setStepGradient(effect, { ...g, stops }), solid: null };
}

/** "Make solid": removes the step's gradient, keeping the selected stop's values. */
export function makeSolid(effect: Effect, stepIndex: number, stopIndex: number): SolidResult {
  const g = getStepGradient(effect, stepIndex);
  if (!g) return { effect, solid: null };
  const stop = g.stops[stopIndex] ?? g.stops[0];
  return { effect: removeStepGradient(effect, stepIndex), solid: stop ? { ...stop.values } : null };
}

/**
 * Writes solid values into step `stepIndex` of the fixtures' category
 * channels (mutates the chasers; capture a channel snapshot first). Types
 * missing in `values` stay. Never grows `stepsCount`.
 */
export function writeStepValues(
  fixtures: readonly Fixture[],
  fixtureIds: readonly (string | number)[],
  category: Effect['category'],
  stepIndex: number,
  values: StopValues,
): void {
  const types = new Set(categoryTypes(category));
  const ids = new Set(fixtureIds.map(String));
  for (const f of fixtures) {
    if (!ids.has(String(f.id))) continue;
    for (const ch of f.channels) {
      const v = values[ch.type];
      if (!types.has(ch.type) || typeof v !== 'number') continue;
      writeStep(ch.chaserConfig, stepIndex, v);
    }
  }
}

/** Writes `v` at step `i` (padding with the last value); false when unchanged or out of range. */
export function writeStep(chaser: { stepValues: number[]; stepsCount: number }, i: number, v: number): boolean {
  if (i < 0 || i >= Math.max(1, chaser.stepsCount)) return false;
  const steps = chaser.stepValues;
  while (steps.length <= i) steps.push(steps[steps.length - 1] ?? 0);
  if (steps[i] === v) return false;
  steps[i] = v;
  return true;
}

// ── Step insert / delete ─────────────────────────────────────────────────────

/**
 * Keeps gradients on their steps when steps are inserted (`delta` +1 at
 * `index`: steps ≥ index move up) or deleted (`delta` −1: the gradient of
 * `index` is dropped, later ones move down).
 */
export function shiftGradientSteps(effect: Effect, index: number, delta: 1 | -1): Effect {
  if (!effect.gradients?.length) return effect;
  const next = effect.gradients
    .filter(g => !(delta < 0 && g.stepIndex === index))
    .map(g => (g.stepIndex >= index + (delta < 0 ? 1 : 0) ? { ...g, stepIndex: g.stepIndex + delta } : g));
  const { gradients: _g, ...base } = effect;
  return next.length ? { ...base, gradients: next } : base;
}

// ── Display ──────────────────────────────────────────────────────────────────

/** CSS color of stop values (RGB + white like the step swatches; dimmer as grey). */
export function stopCss(values: StopValues): string {
  const white = values.WHITE ?? 0;
  if (['RED', 'GREEN', 'BLUE'].some(t => typeof values[t] === 'number')) {
    const c = (t: string) => Math.min(255, Math.round((values[t] ?? 0) + white));
    return `rgb(${c('RED')}, ${c('GREEN')}, ${c('BLUE')})`;
  }
  const v = Math.min(255, Math.round(values.DIMMER ?? white));
  return `rgb(${v}, ${v}, ${v})`;
}

/** CSS linear gradient of the stops (chip / timeline swatch, ribbon). */
export function gradientCss(gradient: StepGradient, angle = '90deg'): string {
  const parts = sortStops(gradient.stops).map(s => `${stopCss(s.values)} ${Math.round(s.pos * 1000) / 10}%`);
  return `linear-gradient(${angle}, ${parts.join(', ')})`;
}
