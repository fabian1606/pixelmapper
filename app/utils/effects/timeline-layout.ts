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
 *
 * Groups: motion and texture are separate effects, and a selection can
 * touch several effects of one layer ("Motion A", "Motion B"). Each one is
 * its own group (`TimelineLayer` with `effectId`); all groups share the
 * axis (the longest section of the axis unit over steps and every group),
 * while each group repeats on the cycle the engine plays for its effect:
 * its own layer together with the steps (`effectCycle`).
 *
 * All channels: `others` adds the steps and groups of further channel
 * categories of the selection (key prefix `<category>/`). They share the
 * axis, are never active, and repeat with their own category's steps.
 */
import type { ChannelChaserConfig } from '~/utils/engine/types';
import { compactRowMap, rowOf } from './element-rows';
import { chaserSection, chaserStepLengths, cycleFor, speedUnit, stepStarts, timingSection } from './timing';
import type { LayerSection, TimeUnit } from './timing';
import { convertLength, speedLengthIn, unitFactor } from './timeline-units';
import { createLayerTiming, DEFAULT_LAYER_BEATS } from './defaults';
import type { Effect, EffectLayer, LayerTiming, MotionKind, Playback, TextureKind } from './types';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { ViewFace } from '~/utils/views/view-faces';

// ── Types ────────────────────────────────────────────────────────────────────

/** Item of a motion/texture group (segment or texture). */
type GroupItem = { id: string; start: number; end: number; row?: number; kind: MotionKind | TextureKind; view?: ViewFace };

/** One effect of a layer shown as a group. */
export interface TimelineGroupInput {
  /** The effect's id; null = placeholder for "no effect yet" (created on the first edit). */
  effectId: string | null;
  timing: LayerTiming;
  items: readonly GroupItem[];
}

/** Steps and groups of one further channel category ("all channels"). */
export interface TimelineCategoryInput {
  category: ChannelCategoryKey;
  /** Representative steps chaser of the category's channels (null = none). */
  steps: ChannelChaserConfig | null;
  groups: { motion: readonly TimelineGroupInput[]; texture: readonly TimelineGroupInput[] };
}

/** Input of `computeTimelineLayout`. */
export interface TimelineInput {
  /** Category of the edited (panel) groups; set on their layers. */
  category?: ChannelCategoryKey;
  /** Further categories (all channels), never active. */
  others?: readonly TimelineCategoryInput[];
  /**
   * Display order of the categories (the panel's). The edited category keeps
   * its place in it instead of moving to the top; without it, it comes first.
   */
  order?: readonly ChannelCategoryKey[];
  /**
   * Single motion/texture pair (one group per layer). Used when `groups` is
   * absent — tests and the single-step helper.
   */
  effect?: Pick<Effect, 'motion' | 'texture'>;
  /** The groups per layer (effects of the selection, list order). */
  groups?: { motion: readonly TimelineGroupInput[]; texture: readonly TimelineGroupInput[] };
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
  /** View face of a segment or texture when it is not top (face label); undefined = top. */
  view?: ViewFace;
  /** Steps: width of the fade-in ramp at the block start, in progress units. */
  fade?: number;
}

/** One group in the timeline: the steps, or one effect of the motion/texture layer. */
export interface TimelineLayer {
  layer: EffectLayer;
  /** Unique key of the group (`steps`, `motion:<effectId>`, `motion:new`, …). */
  key: string;
  /** Effect of a motion/texture group; null for steps and the placeholder group. */
  effectId: string | null;
  /** Timing of a motion/texture group (playhead); undefined for steps. */
  timing?: LayerTiming;
  /** Channel category of the group (when given in the input). */
  category?: ChannelCategoryKey;
  /** The edited category's group (false for the further categories of "all channels"). */
  main: boolean;
  /** Steps groups: their chaser (playhead of a further category); undefined otherwise. */
  chaser?: ChannelChaserConfig | null;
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
  /** Groups in fixed layer order (steps, motion…, texture…), list order inside a layer. */
  layers: TimelineLayer[];
}

// ── Constants ────────────────────────────────────────────────────────────────

const EPS = 1e-9;

// ── Per-layer facts ──────────────────────────────────────────────────────────

/** Unit, length, offset, playback and content of a layer before layout. */
interface LayerFacts {
  layer: EffectLayer;
  key: string;
  category?: ChannelCategoryKey;
  main: boolean;
  /** Steps chaser of the fact's category. */
  steps: ChannelChaserConfig | null;
  effectId: string | null;
  timing?: LayerTiming;
  items: readonly GroupItem[];
  /** The only group of its layer (a placeholder then still shows on the active tab). */
  only: boolean;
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

/** Groups per layer (an empty layer gets one placeholder group). */
function withPlaceholders(g: { motion: readonly TimelineGroupInput[]; texture: readonly TimelineGroupInput[] }): { motion: readonly TimelineGroupInput[]; texture: readonly TimelineGroupInput[] } {
  const orPlaceholder = (list: readonly TimelineGroupInput[]): readonly TimelineGroupInput[] =>
    list.length > 0 ? list : [{ effectId: null, timing: createLayerTiming(), items: [] }];
  return { motion: orPlaceholder(g.motion), texture: orPlaceholder(g.texture) };
}

/** Groups of the edited category from the input. */
function inputGroups(input: TimelineInput): { motion: readonly TimelineGroupInput[]; texture: readonly TimelineGroupInput[] } {
  return withPlaceholders(input.groups ?? {
    motion: input.effect ? [{ effectId: null, ...input.effect.motion }] : [],
    texture: input.effect ? [{ effectId: null, ...input.effect.texture }] : [],
  });
}

/** Facts of one category: its steps and every motion/texture group (steps missing → empty beat layer). */
function categoryFacts(
  steps: ChannelChaserConfig | null,
  groups: { motion: readonly TimelineGroupInput[]; texture: readonly TimelineGroupInput[] },
  prefix: string,
  category: ChannelCategoryKey | undefined,
  main: boolean,
): LayerFacts[] {
  const stepsPlay = steps ? chaserSection(steps) !== null : false;
  const shared = { category, main, steps };
  const stepsBase = { ...shared, layer: 'steps' as const, key: `${prefix}steps`, effectId: null, items: [], only: true };
  const stepsFacts: LayerFacts = steps
    ? {
        ...stepsBase,
        unit: speedUnit(steps.stepDuration),
        length: stepsPlay ? stepStarts(chaserStepLengths(steps)).total : 0,
        offset: stepsPlay && steps.stepDuration.mode === 'beat' ? steps.stepDuration.beatOffset || 0 : 0,
        playback: stepsPlay ? steps.playback ?? 'loop' : 'loop',
        hasContent: stepsPlay,
        fill: !stepsPlay,
      }
    : { ...stepsBase, unit: 'beat', length: 0, offset: 0, playback: 'loop', hasContent: false };
  const fromGroup = (layer: 'motion' | 'texture', g: TimelineGroupInput, only: boolean): LayerFacts => {
    const section = timingSection(g.timing);
    return {
      ...shared,
      layer,
      key: `${prefix}${layer}:${g.effectId ?? 'new'}`,
      effectId: g.effectId,
      timing: g.timing,
      items: g.items,
      only,
      unit: section.unit,
      length: section.length,
      offset: g.timing.speed.mode === 'beat' ? g.timing.speed.beatOffset || 0 : 0,
      playback: g.timing.playback,
      hasContent: g.items.length > 0,
    };
  };
  return [
    stepsFacts,
    ...groups.motion.map(g => fromGroup('motion', g, groups.motion.length === 1)),
    ...groups.texture.map(g => fromGroup('texture', g, groups.texture.length === 1)),
  ];
}

/** Facts of every category: the edited one and the further ones, in `order` (edited first without it). */
function layerFacts(input: TimelineInput): LayerFacts[] {
  const blocks = [
    { category: input.category, facts: categoryFacts(input.steps ?? null, inputGroups(input), '', input.category, true) },
    ...(input.others ?? []).map(o => ({ category: o.category, facts: categoryFacts(o.steps, withPlaceholders(o.groups), `${o.category}/`, o.category, false) })),
  ];
  const order = input.order;
  if (order) {
    const rank = (c: ChannelCategoryKey | undefined) => {
      const i = c ? order.indexOf(c) : -1;
      return i === -1 ? order.length : i;
    };
    // Stable: categories missing from the order keep their place behind.
    blocks.sort((a, b) => rank(a.category) - rank(b.category));
  }
  return blocks.flatMap(b => b.facts);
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
function itemBlocks(layer: 'motion' | 'texture', items: readonly GroupItem[]): TimelineBlock[] {
  const rows = compactRowMap(items);
  return items.map((it, index) => ({
    id: it.id,
    layer,
    index,
    start: it.start,
    end: it.end,
    row: rows.get(rowOf(it)) ?? 0,
    kind: it.kind,
    // Only non-top faces get a label (missing = top).
    ...(it.view && it.view !== 'top' ? { view: it.view } : {}),
  }));
}

// ── Layout ───────────────────────────────────────────────────────────────────

/** Section of a group's own layer (none without elements: empty layers never cut the others). */
function groupSection(f: LayerFacts): LayerSection | null {
  return f.layer !== 'steps' && f.hasContent && f.timing ? timingSection(f.timing) : null;
}

/** Steps section of a chaser (null without one or when static). */
function stepsSectionOf(steps: ChannelChaserConfig | null): LayerSection | null {
  return steps ? chaserSection(steps) : null;
}

/** Computes the full timeline model (see file header). */
export function computeTimelineLayout(input: TimelineInput): TimelineLayout {
  const { activeLayer, bpm } = input;
  const facts = layerFacts(input);
  const active = facts.find(f => f.main && f.layer === activeLayer)!;
  const unit = active.unit;
  // Sections per category (steps + groups with elements); the axis spans all.
  const byCategory = new Map<string, LayerSection[]>();
  for (const f of facts) {
    const key = f.main ? '' : f.category ?? '';
    const list = byCategory.get(key) ?? [];
    const section = f.layer === 'steps' ? stepsSectionOf(f.steps) : groupSection(f);
    if (section && section.length > 0) list.push(section);
    byCategory.set(key, list);
  }
  const sections = [...byCategory.values()].flat();
  const total = axisTotal(facts, sections, unit, active, bpm);

  const layers = facts.map((f): TimelineLayer => {
    const foreign = f.unit !== unit;
    const factor = unitFactor(f.unit, unit, bpm);
    // Steps restart with the longest of their category's groups (the chasers'
    // cycle); a group restarts with its own layer and the steps (its effect's cycle).
    const own = groupSection(f);
    const stepsSection = stepsSectionOf(f.steps);
    const groupSections = f.layer === 'steps'
      ? byCategory.get(f.main ? '' : f.category ?? '') ?? []
      : [...(stepsSection ? [stepsSection] : []), ...(own ? [own] : [])].filter(x => x.length > 0);
    const cycle = cycleFor(groupSections, f.unit);
    // Static steps span the whole axis once (no repetitions).
    const length = f.fill ? total / factor : f.length;
    // Layers without content take no part in the cycle; they repeat on their own.
    const period = f.hasContent ? Math.max(cycle, length) : length;
    const passes = layerPasses(length, period, f.offset, f.playback, factor, total, foreign);
    const original = passes.find(p => !p.ghost && p.kind === 'pass' && !p.clipStart);
    const gapEnd = original ? original.start : 0;
    const blocks = f.layer === 'steps'
      ? (f.steps ? stepBlocks(f.steps, bpm) : [])
      : itemBlocks(f.layer, f.items);
    const isActive = f.main && f.layer === activeLayer;
    return {
      layer: f.layer,
      key: f.key,
      effectId: f.effectId,
      timing: f.timing,
      category: f.category,
      main: f.main,
      chaser: f.layer === 'steps' ? f.steps : undefined,
      active: isActive,
      hasContent: f.hasContent,
      // Steps always show once the channels have any (a single step too); an
      // existing effect shows on its tab even when empty, the placeholder only
      // as the layer's only group.
      visible: f.hasContent
        || (isActive && (f.effectId !== null || f.only))
        || (f.layer === 'steps' && blocks.length > 0),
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
export function singleStepSpan(groups: TimelineInput['groups'] | null, steps: ChannelChaserConfig, bpm: number): number {
  // No groups: empty motion/texture (the default section length).
  return timelineLayer(computeTimelineLayout({ groups: groups ?? undefined, steps, activeLayer: 'steps', bpm }), 'steps').length;
}

/** The first group of one layer of the edited category (steps: the only one). */
export function timelineLayer(layout: TimelineLayout, layer: EffectLayer): TimelineLayer {
  return layout.layers.find(l => l.main && l.layer === layer)!;
}

/** The group with `key`, or undefined. */
export function timelineGroup(layout: TimelineLayout, key: string): TimelineLayer | undefined {
  return layout.layers.find(l => l.key === key);
}

/** Group input of an effect (its own layer's timing and items). */
export function groupInput(effect: Effect, layer: 'motion' | 'texture'): TimelineGroupInput {
  return { effectId: effect.id, timing: effect[layer].timing, items: effect[layer].items };
}

/** Timeline groups of the motion and texture effects a selection touches. */
export function groupsInput(groups: { motion: readonly Effect[]; texture: readonly Effect[] }): NonNullable<TimelineInput['groups']> {
  return { motion: groups.motion.map(e => groupInput(e, 'motion')), texture: groups.texture.map(e => groupInput(e, 'texture')) };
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
