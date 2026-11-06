/**
 * Pure layout model of the effect timeline
 * (architecture/effect-editor-implementation-plan.md §4.4, design doc
 * "Timing und Wiederholungen").
 *
 * The axis counts in the unit of the active tab's layer (beats or ms) and
 * spans one common cycle of that unit (the longest layer, plan §2.3). It is
 * the engine's clock modulo the total: `axis = beatTime mod total` (or
 * `timeMs mod total`), so every layer of the same unit shares one playhead.
 *
 * Per layer the model lists its passes (original + ghost copies) as the
 * engine plays them: `c = (clock + offset) mod cycle`, pass `k` covers
 * `c ∈ [k·len, (k+1)·len)`. Hence:
 * - a pass cut short by the common restart has `cut` (the cut edge);
 * - pingpong passes with odd `k` are `mirrored`;
 * - once-hold has one pass plus a `hold` continuation up to the restart;
 * - the beat offset is a phase advance (`phase.rs`): it shifts the layer
 *   left on the axis, wrapping around the cycle. The region before the
 *   original pass (`offsetGap`) holds the wrapped tail of the previous cycle.
 * Layers in the other unit (`foreignUnit`) are converted at the current BPM,
 * never get cut edges and are clipped at the total.
 *
 * Element blocks are stored in progress units (0–1 of the layer); the
 * helpers below project them onto a pass.
 */
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { compactRowMap, rowOf } from './element-rows';
import { chaserSection, chaserStepLengths, cycleFor, effectSections, speedUnit, stepStarts, timingSection } from './timing';
import type { LayerSection, TimeUnit } from './timing';
import { convertLength, speedLengthIn, unitFactor } from './timeline-units';
import { createEffect, DEFAULT_LAYER_BEATS } from './defaults';
import type { Effect, EffectLayer, MotionKind, Playback, TextureKind } from './types';

// ── Types ────────────────────────────────────────────────────────────────────

/** Input of `computeTimelineLayout`. */
export interface TimelineInput {
  effect: Pick<Effect, 'motion' | 'texture'>;
  /** Representative steps chaser of the edited channels (null = no steps). */
  steps?: ChannelChaserConfig | null;
  /** Layer of the active tab; decides the axis unit. */
  activeLayer: EffectLayer;
  /** Current global BPM (converts between beats and ms). */
  bpm: number;
}

/** One pass of a layer on the axis (original, ghost copy or once-hold continuation). */
export interface LayerPass {
  /** Pass index `k` inside the cycle (0 = the original's pass). */
  pass: number;
  /** `pass` = the layer plays; `hold` = once-hold keeps its last state. */
  kind: 'pass' | 'hold';
  /** False only for the editable original (pass 0 in the first cycle). */
  ghost: boolean;
  /** Pingpong odd pass: progress runs right → left. */
  mirrored: boolean;
  /** Axis position of the pass's left edge (unclipped; may lie outside 0..total). */
  origin: number;
  /** Natural length on the axis (a full pass; the hold's own length for `hold`). */
  length: number;
  /** Visible window on the axis (clipped by the restart and by 0..total). */
  start: number;
  end: number;
  /** Ended early by the common restart: draw a cut edge (never for foreign units). */
  cut: boolean;
  /** Clipped at the axis edges (the content continues on the other side). */
  clipStart: boolean;
  clipEnd: boolean;
}

/** One element of a layer in progress units. */
export interface TimelineBlock {
  /** Element id (motion/texture) or the step index as string (steps, like `editor-state`). */
  id: string;
  layer: EffectLayer;
  /** Index in the layer's item list / step index. */
  index: number;
  /** Progress 0–1 within the layer section. */
  start: number;
  end: number;
  /** Display row after compaction (empty rows disappear, rule 24). */
  row: number;
  /** Kind of a segment or texture (icon); undefined for steps. */
  kind?: MotionKind | TextureKind;
  /** Steps: width of the fade-in ramp at the block start, in progress units. */
  fade?: number;
}

/** One layer's group in the timeline. */
export interface TimelineLayer {
  layer: EffectLayer;
  /** Group of the active tab (expanded, coloured). */
  active: boolean;
  /** Content beyond the default (≥ 2 playing steps, ≥ 1 segment / texture). */
  hasContent: boolean;
  /** Group shown: content, active tab, or any steps. */
  visible: boolean;
  /** Own unit and whether it differs from the axis unit. */
  unit: TimeUnit;
  foreignUnit: boolean;
  playback: Playback;
  /** Section length, common cycle (0 = none), repeat period and beat offset, in the own unit. */
  length: number;
  cycle: number;
  period: number;
  offset: number;
  /** Own unit → axis unit factor. */
  factor: number;
  /** Axis region before the original pass (wrapped tail of the previous cycle); null without offset. */
  offsetGap: { start: number; end: number } | null;
  passes: LayerPass[];
  blocks: TimelineBlock[];
  /** Number of display rows (0 for an empty layer; steps: 1). */
  rowCount: number;
}

/** The whole timeline model. */
export interface TimelineLayout {
  /** Axis unit = unit of the active layer. */
  unit: TimeUnit;
  /** Axis length in `unit` (one common cycle). */
  total: number;
  bpm: number;
  activeLayer: EffectLayer;
  /** Groups in fixed order: steps, motion, texture. */
  layers: TimelineLayer[];
}

// ── Constants ────────────────────────────────────────────────────────────────

const EPS = 1e-9;

// ── Per-layer facts ──────────────────────────────────────────────────────────

/** Unit, length, offset, playback and content of a layer before layout. */
interface LayerFacts {
  layer: EffectLayer;
  unit: TimeUnit;
  length: number;
  offset: number;
  playback: Playback;
  hasContent: boolean;
  /**
   * Static steps (one step, or not playing): a constant value, so the layer
   * has no length of its own and is drawn over the whole axis without
   * repetitions. `length` is 0 so it never sets the axis length.
   */
  fill?: boolean;
}

/** Facts of all three layers (steps missing → empty beat layer). */
function layerFacts(input: TimelineInput): LayerFacts[] {
  const { effect, steps } = input;
  const stepsPlay = steps ? chaserSection(steps) !== null : false;
  const stepsFacts: LayerFacts = steps
    ? {
        layer: 'steps',
        unit: speedUnit(steps.stepDuration),
        length: stepsPlay ? stepStarts(chaserStepLengths(steps)).total : 0,
        offset: stepsPlay && steps.stepDuration.mode === 'beat' ? steps.stepDuration.beatOffset || 0 : 0,
        playback: stepsPlay ? steps.playback ?? 'loop' : 'loop',
        hasContent: stepsPlay,
        fill: !stepsPlay,
      }
    : { layer: 'steps', unit: 'beat', length: 0, offset: 0, playback: 'loop', hasContent: false };
  const fromTiming = (layer: 'motion' | 'texture'): LayerFacts => {
    const { timing, items } = effect[layer];
    const section = timingSection(timing);
    return {
      layer,
      unit: section.unit,
      length: section.length,
      offset: timing.speed.mode === 'beat' ? timing.speed.beatOffset || 0 : 0,
      playback: timing.playback,
      hasContent: items.length > 0,
    };
  };
  return [stepsFacts, fromTiming('motion'), fromTiming('texture')];
}

/**
 * Axis length: the common cycle of the active unit; without one the active
 * layer's own length, then the longest converted other layer, then the
 * default section (8 beats).
 */
function axisTotal(facts: readonly LayerFacts[], sections: readonly LayerSection[], unit: TimeUnit, active: LayerFacts, bpm: number): number {
  const cycle = cycleFor(sections, unit);
  if (cycle > 0) return cycle;
  if (active.length > 0) return active.length;
  const foreign = sections.reduce((m, s) => Math.max(m, convertLength(s.length, s.unit, unit, bpm)), 0);
  if (foreign > 0) return foreign;
  const fallback = facts.find(f => f.length > 0);
  return fallback ? convertLength(fallback.length, fallback.unit, unit, bpm) : convertLength(DEFAULT_LAYER_BEATS, 'beat', unit, bpm);
}

// ── Passes ───────────────────────────────────────────────────────────────────

/** A pass in the layer's own cycle space before it is placed on the axis. */
interface RawPass {
  pass: number;
  kind: 'pass' | 'hold';
  c0: number;
  c1: number;
  natural: number;
  cut: boolean;
}

/** Passes of one period (cycle) in the own unit, by playback. */
function rawPasses(length: number, period: number, playback: Playback): RawPass[] {
  if (playback === 'once-hold') {
    const out: RawPass[] = [{ pass: 0, kind: 'pass', c0: 0, c1: Math.min(length, period), natural: length, cut: period < length - EPS }];
    if (period > length + EPS) out.push({ pass: 1, kind: 'hold', c0: length, c1: period, natural: period - length, cut: false });
    return out;
  }
  const out: RawPass[] = [];
  const count = Math.ceil(period / length - 1e-7);
  for (let k = 0; k < count; k++) {
    const c0 = k * length;
    const c1 = Math.min(c0 + length, period);
    out.push({ pass: k, kind: 'pass', c0, c1, natural: length, cut: c1 < c0 + length - 1e-7 });
  }
  return out;
}

/** Euclidean modulo. */
function mod(x: number, m: number): number {
  return ((x % m) + m) % m;
}

/**
 * Places a layer's passes on the axis `0..total`: the axis position of
 * cycle position `c` is `c − offset` (mod period), every period repeats.
 */
export function layerPasses(
  length: number,
  period: number,
  offset: number,
  playback: Playback,
  factor: number,
  total: number,
  foreign: boolean,
): LayerPass[] {
  if (!(length > 0) || !(period > 0) || !(total > 0) || !(factor > 0)) return [];
  const P = period * factor;
  const O = mod(offset * factor, P);
  const out: LayerPass[] = [];
  for (const raw of rawPasses(length, period, playback)) {
    const a = raw.c0 * factor - O;
    const b = raw.c1 * factor - O;
    const mFirst = Math.floor(-b / P);
    const mLast = Math.ceil((total - a) / P);
    for (let m = mFirst; m <= mLast; m++) {
      const s = a + m * P;
      const e = b + m * P;
      const vs = Math.max(0, s);
      const ve = Math.min(total, e);
      if (ve - vs <= EPS) continue;
      const clipEnd = ve < e - EPS;
      out.push({
        pass: raw.pass,
        kind: raw.kind,
        // The original is pass 0 of the first period (its pieces overlap 0..P).
        ghost: !(raw.kind === 'pass' && raw.pass === 0 && s < P - EPS && e > EPS),
        mirrored: playback === 'pingpong' && raw.pass % 2 === 1,
        origin: s,
        length: raw.natural * factor,
        start: vs,
        end: ve,
        cut: raw.cut && !foreign && !clipEnd,
        clipStart: vs > s + EPS,
        clipEnd,
      });
    }
  }
  return out.sort((x, y) => x.start - y.start);
}

// ── Projection helpers ───────────────────────────────────────────────────────

/** Axis position of layer progress `p` inside a pass (mirrored passes run right → left). */
export function progressToAxis(pass: LayerPass, p: number): number {
  return pass.origin + (pass.mirrored ? 1 - p : p) * pass.length;
}

/** Layer progress at axis position `x` inside a pass (unclamped). */
export function axisToProgress(pass: LayerPass, x: number): number {
  if (!(pass.length > 0)) return 0;
  const t = (x - pass.origin) / pass.length;
  return pass.mirrored ? 1 - t : t;
}

/** Visible axis span of a progress window in a pass, or null when it lies outside the visible part. */
export function projectSpan(pass: LayerPass, start: number, end: number): { start: number; end: number } | null {
  const a = progressToAxis(pass, start);
  const b = progressToAxis(pass, end);
  const lo = Math.max(Math.min(a, b), pass.start);
  const hi = Math.min(Math.max(a, b), pass.end);
  return hi - lo > EPS ? { start: lo, end: hi } : null;
}

/** The editable original's passes of a layer (pass 0 may be split at the axis wrap). */
export function originalPasses(layer: TimelineLayer): LayerPass[] {
  return layer.passes.filter(p => !p.ghost);
}

// ── Blocks ───────────────────────────────────────────────────────────────────

/** Step blocks from the chaser's step lengths, with the fade ramp width. */
function stepBlocks(steps: ChannelChaserConfig, bpm: number): TimelineBlock[] {
  const lengths = chaserStepLengths(steps);
  const { starts, total } = stepStarts(lengths);
  if (!(total > 0)) return [];
  const fade = speedLengthIn(steps.fadeDuration, speedUnit(steps.stepDuration), bpm);
  return lengths.map((len, i) => ({
    id: String(i),
    layer: 'steps' as const,
    index: i,
    start: starts[i]! / total,
    end: (starts[i]! + len) / total,
    row: 0,
    fade: Math.min(fade, len) / total,
  }));
}

/** Blocks of motion segments or textures with compacted rows. */
function itemBlocks(layer: 'motion' | 'texture', items: readonly { id: string; start: number; end: number; row?: number; kind: MotionKind | TextureKind }[]): TimelineBlock[] {
  const rows = compactRowMap(items);
  return items.map((it, index) => ({
    id: it.id,
    layer,
    index,
    start: it.start,
    end: it.end,
    row: rows.get(rowOf(it)) ?? 0,
    kind: it.kind,
  }));
}

// ── Layout ───────────────────────────────────────────────────────────────────

/** Computes the full timeline model (see file header). */
export function computeTimelineLayout(input: TimelineInput): TimelineLayout {
  const { effect, steps, activeLayer, bpm } = input;
  const facts = layerFacts(input);
  const active = facts.find(f => f.layer === activeLayer)!;
  const unit = active.unit;
  const sections = effectSections(effect, steps);
  const total = axisTotal(facts, sections, unit, active, bpm);

  const layers = facts.map((f): TimelineLayer => {
    const foreign = f.unit !== unit;
    const factor = unitFactor(f.unit, unit, bpm);
    const cycle = cycleFor(sections, f.unit);
    // Static steps span the whole axis once (no repetitions).
    const length = f.fill ? total / factor : f.length;
    // Layers without content take no part in the cycle; they repeat on their own.
    const period = f.hasContent ? Math.max(cycle, length) : length;
    const passes = layerPasses(length, period, f.offset, f.playback, factor, total, foreign);
    const original = passes.find(p => !p.ghost && p.kind === 'pass' && !p.clipStart);
    const gapEnd = original ? original.start : 0;
    const blocks = f.layer === 'steps'
      ? (steps ? stepBlocks(steps, bpm) : [])
      : itemBlocks(f.layer, effect[f.layer].items);
    return {
      layer: f.layer,
      active: f.layer === activeLayer,
      hasContent: f.hasContent,
      // Steps always show once the channels have any (a single step too).
      visible: f.hasContent || f.layer === activeLayer || (f.layer === 'steps' && blocks.length > 0),
      unit: f.unit,
      foreignUnit: foreign,
      playback: f.playback,
      length,
      cycle,
      period,
      offset: f.offset,
      factor,
      offsetGap: gapEnd > EPS ? { start: 0, end: gapEnd } : null,
      passes,
      blocks,
      rowCount: f.layer === 'steps' ? (blocks.length > 0 ? 1 : 0) : blocks.reduce((m, b) => Math.max(m, b.row + 1), 0),
    };
  });

  return { unit, total, bpm, activeLayer, layers };
}

/**
 * Length a single (static) step stands for, in the chaser's unit: the
 * timeline length with the steps tab active. Adding a second step splits it
 * (`splitSingleStep`), so the steps fill the timeline like the one step did.
 */
export function singleStepSpan(effect: Effect | null, steps: ChannelChaserConfig, bpm: number): number {
  // No effect yet: empty motion/texture (the default section length).
  const shown = effect ?? createEffect('color', [], 'blank');
  return timelineLayer(computeTimelineLayout({ effect: shown, steps, activeLayer: 'steps', bpm }), 'steps').length;
}

/** The group of one layer in a layout. */
export function timelineLayer(layout: TimelineLayout, layer: EffectLayer): TimelineLayer {
  return layout.layers.find(l => l.layer === layer)!;
}

/** Axis position of the playhead: the active unit's clock modulo the total. */
export function axisPlayhead(layout: Pick<TimelineLayout, 'unit' | 'total'>, beatTime: number, timeMs: number): number {
  if (!(layout.total > 0)) return 0;
  return mod(layout.unit === 'time' ? timeMs : beatTime, layout.total);
}

export { rulerStep, rulerTicks, formatBarBeat, formatSeconds, formatPosition } from './timeline-units';
export type { RulerTick } from './timeline-units';
export { snap, snapTargets } from './timeline-snap';
export type { SnapResult, SnapTarget } from './timeline-snap';
