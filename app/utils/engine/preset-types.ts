import type { Effect } from '~/utils/effects/types';
import type { ChannelChaserConfig, ChannelType } from './types';

/**
 * High-level category grouping for a preset entry.
 * Used to determine the label and icon in the sidebar.
 */
export type PresetCategoryType = 'color' | 'movement' | 'beam' | 'dimmer' | 'other';

/**
 * A snapshot of a single channel's programmed state at the time the preset was saved.
 */
export interface PresetChannelSnapshot {
  /** Index of this channel within fixture.channels (stable, from OFL mode order). */
  channelIndex: number;
  channelType: ChannelType;
  stepValues: number[];
  /**
   * Deep copy of the channel's chaser (steps layer): step durations and, since
   * the effect editor, `stepLengths` / `playback` / `cycle`.
   */
  chaserConfig?: ChannelChaserConfig;
}

/**
 * A group of fixtures (by ID and name) that share the same effect/category within a preset.
 * E.g., all fixtures that have RED/GREEN/BLUE channels programmed are grouped as "color".
 */
export interface PresetCategory {
  /** Discriminates the category icon and label in the sidebar */
  type: PresetCategoryType;
  /** Human-readable label, e.g. "MH-X25", "sls-7 led #1" */
  label: string;
  /** The ID(s) of the fixture(s) this category entry captures */
  fixtureIds: (string | number)[];
  /** The channel snapshots for all affected channels of these fixtures */
  channels: PresetChannelSnapshot[];
  /**
   * Motion + texture snapshot of one effect (effect-editor plan §4.1). Set on
   * "effect rows" (`channels` is then empty): one row per captured effect, so
   * the effect keeps its id and its whole fixture set. `fixtureIds` of the
   * snapshot is always empty — the row's `fixtureIds` own the targets. A
   * snapshot without motion and texture items (`isEffectEmpty`) marks
   * "no effect" in a variant (the base's effect was removed).
   */
  effect?: Effect;
}

export type PresetType = 'normal' | 'flash' | 'overwrite';
export type OverwriteTarget = 'strobe' | 'blind' | 'blackout';

/**
 * A named preset containing grouped channel state information,
 * ready to be applied back to matching fixtures.
 */
export interface Preset {
  id: string;
  name: string;
  /** ISO timestamp when this preset was saved */
  createdAt: string;
  /** The type of this preset (affects live mode behavior) */
  type?: PresetType;
  /** If type is overwrite, specifies which global function this replaces */
  overwriteTarget?: OverwriteTarget;
  /** The grouped category entries */
  categories: PresetCategory[];
  /** Optional ID of the base preset this is a variant of */
  basePresetId?: string;
  /** Optional manual color override (hex). When absent, color is derived from `categories`. */
  color?: string;
}
