/**
 * Pure edit operations on the steps layer, i.e. on one channel's
 * `ChannelChaserConfig` (design rules 25, 28, 29; plan D6).
 *
 * Steps are gapless: their positions follow from `stepLengths` (in
 * `stepDuration`'s unit; absent = every step lasts `stepDuration`). Every
 * function returns a patch for one chaser; the caller applies it to every
 * chaser of the edited channels (values differ per channel, so patches that
 * touch `stepValues` must be computed per chaser) and commits the channels
 * as one undo step.
 */
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { chaserStepLengths, speedLength, speedUnit, stepStarts } from './timing';
import { gridStep } from './timeline-units';

/** Fields a step edit may change. */
export type ChaserPatch = Partial<Pick<ChannelChaserConfig, 'stepLengths' | 'stepValues' | 'stepsCount' | 'activeEditStep' | 'isPlaying' | 'stepDuration'>>;

/** Fields the operations read. */
type ChaserIn = Pick<ChannelChaserConfig, 'stepsCount' | 'stepDuration' | 'stepLengths'>;

/** Float tolerance for lengths. */
const EPS = 1e-9;

// ── Lengths ──────────────────────────────────────────────────────────────────

/** Shortest step: the 1/16-beat grid in the chaser's unit (plan D11). */
export function minStepLength(chaser: Pick<ChannelChaserConfig, 'stepDuration'>, bpm = 120): number {
  return gridStep(speedUnit(chaser.stepDuration), bpm);
}

/**
 * `stepLengths` to store: undefined when every step equals the step
 * duration (the plain "Step length" case), else the explicit list.
 */
export function normalizeStepLengths(chaser: Pick<ChannelChaserConfig, 'stepDuration'>, lengths: readonly number[]): number[] | undefined {
  const fallback = speedLength(chaser.stepDuration);
  return lengths.every(l => Math.abs(l - fallback) < EPS) ? undefined : [...lengths];
}

/** Pads `values` to `count` entries with the last value (like `use-chaser-steps.ts`). */
function paddedValues(values: readonly number[], count: number): number[] {
  const out = values.slice(0, Math.max(count, values.length));
  while (out.length < count) out.push(out[out.length - 1] ?? 0);
  return out;
}

// ── Boundaries and lengths (rule 25) ─────────────────────────────────────────

/**
 * Drags the boundary between step `boundary − 1` and step `boundary`
 * (1 … count−1) to `position` (from the section start, chaser unit). Only
 * these two steps change; the section keeps its length (gapless, rule 25).
 * Each keeps at least `minLength`.
 */
export function dragStepBoundary(chaser: ChaserIn, boundary: number, position: number, minLength = minStepLength(chaser)): ChaserPatch {
  const lengths = chaserStepLengths(chaser);
  if (boundary < 1 || boundary >= lengths.length) return {};
  const { starts } = stepStarts(lengths);
  const lo = starts[boundary - 1]!;
  const hi = starts[boundary]! + lengths[boundary]!;
  const min = Math.min(minLength, (hi - lo) / 2);
  const pos = Math.min(hi - min, Math.max(lo + min, position));
  const next = [...lengths];
  next[boundary - 1] = pos - lo;
  next[boundary] = hi - pos;
  return { stepLengths: normalizeStepLengths(chaser, next) };
}

/**
 * Gives one step its own length (dragging the end of the last step, or a
 * typed length). Later steps move with it, so the section length changes.
 */
export function resizeStep(chaser: ChaserIn, index: number, length: number, minLength = minStepLength(chaser)): ChaserPatch {
  const lengths = chaserStepLengths(chaser);
  if (index < 0 || index >= lengths.length || !Number.isFinite(length)) return {};
  const next = [...lengths];
  next[index] = Math.max(minLength, length);
  return { stepLengths: normalizeStepLengths(chaser, next) };
}

/**
 * Sets the section length (sum of the steps): all steps scale with it.
 * Equal steps stay equal through `stepDuration`; own lengths scale.
 */
export function setStepsTotal(chaser: ChaserIn, total: number): ChaserPatch {
  const lengths = chaserStepLengths(chaser);
  const current = stepStarts(lengths).total;
  if (!(total > 0) || !(current > 0) || lengths.length === 0) return {};
  const scale = total / current;
  if (!chaser.stepLengths) {
    const each = total / lengths.length;
    const stepDuration = chaser.stepDuration.mode === 'time'
      ? { ...chaser.stepDuration, timeMs: each }
      : { ...chaser.stepDuration, beatValue: each };
    return { stepDuration };
  }
  return { stepLengths: normalizeStepLengths(chaser, lengths.map(l => l * scale)) };
}

// ── Creating and deleting (rules 28, 29) ─────────────────────────────────────

/**
 * Double-click in the steps group (rule 28): splits the step under
 * `position` (chaser unit, from the section start) there. The new step
 * copies the split step's value and becomes the edited step; the section
 * keeps its length. Positions closer than `minLength` to an edge split at
 * that distance.
 */
export function insertStepAt(
  chaser: ChaserIn & Pick<ChannelChaserConfig, 'stepValues'>,
  position: number,
  minLength = minStepLength(chaser),
): ChaserPatch {
  const lengths = chaserStepLengths(chaser);
  const { starts, total } = stepStarts(lengths);
  if (!(total > 0)) return {};
  const pos = Math.min(total, Math.max(0, position));
  let index = lengths.findIndex((len, i) => pos >= starts[i]! && pos < starts[i]! + len);
  if (index < 0) index = lengths.length - 1;
  const len = lengths[index]!;
  const min = Math.min(minLength, len / 2);
  const left = Math.min(len - min, Math.max(min, pos - starts[index]!));
  const nextLengths = [...lengths.slice(0, index), left, len - left, ...lengths.slice(index + 1)];
  const values = paddedValues(chaser.stepValues, lengths.length);
  const nextValues = [...values.slice(0, index + 1), values[index]!, ...values.slice(index + 1)];
  return {
    stepLengths: normalizeStepLengths(chaser, nextLengths),
    stepValues: nextValues,
    stepsCount: lengths.length + 1,
    activeEditStep: index + 1,
    isPlaying: true,
  };
}

/**
 * Adds a second step to a single (static) step. A single step is a constant
 * value over the whole timeline, so it has no length of its own: the two
 * steps share `fullLength` (the timeline length in the chaser's unit), split
 * at `position` (default: the middle). Equal halves store one step length;
 * otherwise both lengths are explicit. The new step copies the value.
 */
export function splitSingleStep(
  chaser: ChaserIn & Pick<ChannelChaserConfig, 'stepValues'>,
  fullLength: number,
  position = fullLength / 2,
  minLength = minStepLength(chaser),
): ChaserPatch {
  if (!(fullLength > 0)) return {};
  const min = Math.min(minLength, fullLength / 2);
  const left = Math.min(fullLength - min, Math.max(min, position));
  const half = fullLength / 2;
  const key = chaser.stepDuration.mode === 'time' ? 'timeMs' : 'beatValue';
  const stepDuration = { ...chaser.stepDuration, [key]: half };
  const value = paddedValues(chaser.stepValues, 1)[0]!;
  return {
    stepDuration,
    stepLengths: Math.abs(left - half) < EPS ? undefined : [left, fullLength - left],
    stepValues: [value, value],
    stepsCount: 2,
    activeEditStep: 1,
    isPlaying: true,
  };
}

/**
 * Deletes step `index` (rule 29). The last remaining step cannot be
 * deleted: returns null. Later steps move up; the edited step follows the
 * same rule as the panel's delete.
 */
export function deleteStep(
  chaser: ChaserIn & Pick<ChannelChaserConfig, 'stepValues' | 'activeEditStep'>,
  index: number,
): ChaserPatch | null {
  const count = chaser.stepsCount;
  if (count <= 1 || index < 0 || index >= count) return null;
  const lengths = chaserStepLengths(chaser);
  const values = paddedValues(chaser.stepValues, count);
  values.splice(index, 1);
  lengths.splice(index, 1);
  const active = chaser.activeEditStep;
  const activeEditStep = active > index ? active - 1 : Math.min(active, count - 2);
  return {
    stepValues: values,
    stepsCount: count - 1,
    activeEditStep,
    stepLengths: chaser.stepLengths ? normalizeStepLengths(chaser, lengths) : undefined,
  };
}
