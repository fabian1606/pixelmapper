/**
 * Presets and layers: shared types (architecture/preset-layers-implementation-plan.md §2).
 *
 * A *layer preset* is a `Preset` with `layer` set. It stores only the "what"
 * of one layer (`steps` = values, `motion`, `texture`) of one channel
 * category and knows no fixtures: its `content` is fixture-independent and
 * is turned into ordinary preset rows for a target fixture set by
 * `materializeLayer`. A layer holds one part per channel category it
 * covers. All types are plain JSON (persisted, synced).
 */
import type { Effect, EffectLayer, StepGradient, StopValues } from '~/utils/effects/types';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import type { PresetCategoryType } from '~/utils/engine/preset-types';

/** Fixture id as used across presets and effects. */
export type LayerFixtureId = string | number;

/**
 * Steps of one category by channel type (fixture-independent, plan L7):
 * one value set per step for every target fixture.
 */
export interface LayerValues {
  /** One entry per step: channel type → 0–255. Types a fixture lacks are skipped. */
  steps: StopValues[];
  /** Chaser timing shared by all channels of the category. */
  chaser: Omit<ChannelChaserConfig, 'stepValues'>;
  /** Step gradients in frame coordinates (0–1 inside the target's bounding box). */
  gradients?: Omit<StepGradient, 'fixtureIds'>[];
}

/** Values of one category inside a values layer. */
export interface LayerValuesPart {
  /** Preset row type the part fills (the slot's category). */
  category: PresetCategoryType;
  values: LayerValues;
}

/**
 * Motion / texture of one category inside a layer. The effect keeps its own
 * `ChannelCategoryKey` in `effect.category`; its coordinates are stored in
 * frame coordinates and `effect.fixtureIds` is empty.
 */
export interface LayerEffectPart {
  category: PresetCategoryType;
  effect: Effect;
}

/** One category of a layer. */
export type LayerPart = LayerValuesPart | LayerEffectPart;

/**
 * Content of a layer preset: one kind (`layer`) over one or more channel
 * categories, one part per category (each category at most once). A layer
 * fills one slot `(layer, category)` per part.
 */
export type LayerContent =
  | { layer: 'steps'; parts: LayerValuesPart[] }
  | { layer: 'motion' | 'texture'; parts: LayerEffectPart[] };

/**
 * Single-category shape written before layers had parts. Only read (the
 * resolver normalizes it to one part, `parts.ts`), never written.
 */
export type LegacyLayerContent =
  | { layer: 'steps'; category: PresetCategoryType; values: LayerValues }
  | { layer: 'motion' | 'texture'; category: PresetCategoryType; effect: Effect };

/** One layer preset applied to a set of fixtures (the active state, plan §2.3). */
export interface LayerAssignment {
  presetId: string;
  fixtureIds: LayerFixtureId[];
}

/** Slot a layer fills on one fixture: at most one source per slot (plan L5). */
export interface LayerSlot {
  layer: EffectLayer;
  category: PresetCategoryType;
}

/** Why a layer could not be built from the programmer rows. */
export type AbstractLayerError = 'empty' | 'values-differ';

/** Result of `abstractLayer`. */
export type AbstractLayerResult =
  | { ok: true; content: LayerContent; fixtureIds: LayerFixtureId[]; suggestedName: string }
  | { ok: false; reason: AbstractLayerError; category?: PresetCategoryType };
