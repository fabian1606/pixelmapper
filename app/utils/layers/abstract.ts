/**
 * Programmer rows → fixture-independent layer content (preset-layers plan
 * §4.2). Input are the rows `extractCategories` returns (the unsaved
 * changes or the full state, restricted to the selection by the caller);
 * only rows of the requested kind are used. Every category found in them
 * (or only `category`, when given) becomes one part of the content; the
 * result is refused when any part is (`values-differ`, with its category).
 *
 * - Values (`steps`): channel rows of the category plus effect rows with
 *   `layer: 'steps'` and gradients (see `abstract-values.ts`). Gradients are
 *   stored in frame coordinates of the source fixtures, without
 *   `fixtureIds`.
 * - Motion / texture: the one non-empty effect row of the slot, cloned,
 *   mapped to frame coordinates, `fixtureIds: []`, `pattern.ranks` dropped.
 *   Several effects in the slot cannot become one layer (`values-differ`).
 */
import type { Fixture } from '~/utils/engine/core/fixture';
import type { PresetCategory, PresetCategoryType } from '~/utils/engine/preset-types';
import { cloneEffect, isEffectEmpty } from '~/utils/effects/defaults';
import type { EffectLayer, StepGradient } from '~/utils/effects/types';
import { abstractValues } from './abstract-values';
import { fixtureIndex, presetTypeOfEffectCategory } from './category-channels';
import { createFrameResolver, mapEffect, mapGradient, pickFixtures } from './frame';
import { suggestLayerName } from './naming';
import type { AbstractLayerError, AbstractLayerResult, LayerContent, LayerFixtureId, LayerPart, LayerValues } from './types';

/** Arguments of `abstractLayer`. */
export interface AbstractLayerArgs {
  layer: EffectLayer;
  /** Only this category; absent = every category of the kind in `rows`. */
  category?: PresetCategoryType;
  rows: readonly PresetCategory[];
  fixtures: readonly Fixture[];
}

/** Arguments of one part. */
interface PartArgs {
  layer: EffectLayer;
  category: PresetCategoryType;
  rows: readonly PresetCategory[];
}

/** Result of one part. */
type PartResult =
  | { ok: true; part: LayerPart; fixtureIds: LayerFixtureId[] }
  | { ok: false; reason: AbstractLayerError };

/** True for an effect row of the category whose effect has the given layer. */
function isEffectRowOf(row: PresetCategory, layer: EffectLayer, category: PresetCategoryType): boolean {
  return !!row.effect && row.effect.layer === layer && presetTypeOfEffectCategory(row.effect.category) === category;
}

/** Values part (see the file header). */
function abstractSteps(args: PartArgs, byId: ReadonlyMap<string, Fixture>): PartResult {
  const { category, rows } = args;
  const channelRows: PresetCategory[] = [];
  const gradients: StepGradient[] = [];
  const gradientFixtureIds: LayerFixtureId[] = [];
  for (const row of rows) {
    if (row.channels.length > 0 && !row.effect && row.type === category) channelRows.push(row);
    else if (isEffectRowOf(row, 'steps', category) && row.effect!.gradients?.length) {
      for (const g of row.effect!.gradients!) gradients.push(g);
      for (const id of row.fixtureIds) gradientFixtureIds.push(id);
    }
  }
  if (channelRows.length === 0 && gradients.length === 0) return { ok: false, reason: 'empty' };

  const read = abstractValues(category, channelRows, gradientFixtureIds, gradients, byId);
  if (!read.ok) return read;
  const values: LayerValues = { ...read.values };

  if (gradients.length > 0) {
    // One gradient per step (the first wins), in frame coordinates of the sources.
    const frames = createFrameResolver(pickFixtures(byId, read.fixtureIds));
    const seen = new Set<number>();
    values.gradients = [];
    for (const g of gradients) {
      if (seen.has(g.stepIndex)) continue;
      seen.add(g.stepIndex);
      const copy: Omit<StepGradient, 'fixtureIds'> = {
        stepIndex: g.stepIndex,
        from: { ...g.from },
        to: { ...g.to },
        stops: g.stops.map(s => ({ pos: s.pos, values: { ...s.values } })),
      };
      if (g.view) copy.view = g.view;
      mapGradient(copy, frames, 'to-frame');
      values.gradients.push(copy);
    }
  }
  return { ok: true, part: { category, values }, fixtureIds: read.fixtureIds };
}

/** Motion / texture part (see the file header). */
function abstractEffect(args: PartArgs, byId: ReadonlyMap<string, Fixture>): PartResult {
  const { layer, category, rows } = args;
  const effectRows = rows.filter(r => isEffectRowOf(r, layer, category) && !isEffectEmpty(r.effect!));
  if (effectRows.length === 0) return { ok: false, reason: 'empty' };
  if (effectRows.length > 1) return { ok: false, reason: 'values-differ' };
  const row = effectRows[0]!;

  const sources = pickFixtures(byId, row.fixtureIds);
  if (sources.length === 0) return { ok: false, reason: 'empty' };
  const effect = cloneEffect(row.effect!);
  effect.fixtureIds = [];
  // Short neutral element ids: materializing prefixes them with the effect
  // id, so ids from an earlier materialization do not nest.
  effect.motion.items.forEach((s, i) => { s.id = `m${i}`; });
  effect.texture.items.forEach((t, i) => { t.id = `t${i}`; });
  mapEffect(effect, createFrameResolver(sources), 'to-frame');

  return { ok: true, part: { category, effect }, fixtureIds: sources.map(f => f.id) };
}

/** Categories of the kind's rows, in first-seen order. */
function categoriesOf(layer: EffectLayer, rows: readonly PresetCategory[]): PresetCategoryType[] {
  const out: PresetCategoryType[] = [];
  const push = (c: PresetCategoryType) => { if (!out.includes(c)) out.push(c); };
  for (const row of rows) {
    if (row.effect) {
      if (row.effect.layer === layer) push(presetTypeOfEffectCategory(row.effect.category));
    } else if (layer === 'steps' && row.channels.length > 0) {
      push(row.type);
    }
  }
  return out;
}

/**
 * Programmer rows → layer content (plan §10 A). `fixtures` are the live
 * fixtures (positions for the frame, live values for channels a diff row
 * leaves out). Returns the source fixtures and a suggested name.
 */
export function abstractLayer(args: AbstractLayerArgs): AbstractLayerResult {
  const byId = fixtureIndex(args.fixtures);
  const categories = args.category ? [args.category] : categoriesOf(args.layer, args.rows);
  const parts: LayerPart[] = [];
  const ids = new Map<string, LayerFixtureId>();
  for (const category of categories) {
    const partArgs: PartArgs = { layer: args.layer, category, rows: args.rows };
    const r = args.layer === 'steps' ? abstractSteps(partArgs, byId) : abstractEffect(partArgs, byId);
    if (!r.ok) {
      if (r.reason === 'empty') continue;
      return { ok: false, reason: r.reason, category };
    }
    parts.push(r.part);
    for (const id of r.fixtureIds) if (!ids.has(String(id))) ids.set(String(id), id);
  }
  if (parts.length === 0) return { ok: false, reason: 'empty' };
  const content = { layer: args.layer, parts } as LayerContent;
  return { ok: true, content, fixtureIds: [...ids.values()], suggestedName: suggestLayerName(content, []) };
}
