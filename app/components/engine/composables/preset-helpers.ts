import type { ChannelType, ModifierInstance } from '~/utils/engine/types';
import type {
  PresetCategoryType,
  PresetChannelSnapshot,
} from '~/utils/engine/preset-types';
import { cloneModifier } from '~/utils/engine/modifiers';
import type { Channel } from '~/utils/engine/core/channel';

// ─── Channel category sets ────────────────────────────────────────────────────

export const COLOR_CHANNEL_TYPES = new Set<ChannelType>([
  'RED', 'GREEN', 'BLUE', 'WHITE', 'WARM_WHITE', 'COOL_WHITE',
  'AMBER', 'UV', 'CYAN', 'MAGENTA', 'YELLOW', 'LIME', 'INDIGO',
  'COLOR_WHEEL', 'COLOR_PRESET', 'COLOR_TEMPERATURE',
]);

export const MOVEMENT_CHANNEL_TYPES = new Set<ChannelType>([
  'PAN', 'TILT', 'PANTILT_SPEED',
]);

export const DIMMER_CHANNEL_TYPES = new Set<ChannelType>([
  'DIMMER',
]);

export const BEAM_CHANNEL_TYPES = new Set<ChannelType>([
  'STROBE', 'STROBE_SPEED', 'STROBE_DURATION',
  'ZOOM', 'FOCUS', 'IRIS', 'FROST', 'BEAM_ANGLE', 'BEAM_POSITION',
  'GOBO_WHEEL', 'GOBO_SPIN', 'PRISM', 'PRISM_ROTATION', 'BLADE',
]);

// ─── Category type helpers ────────────────────────────────────────────────────

export function getCategoryType(channelType: ChannelType): PresetCategoryType {
  if (COLOR_CHANNEL_TYPES.has(channelType)) return 'color';
  if (MOVEMENT_CHANNEL_TYPES.has(channelType)) return 'movement';
  if (DIMMER_CHANNEL_TYPES.has(channelType)) return 'dimmer';
  if (BEAM_CHANNEL_TYPES.has(channelType)) return 'beam';
  return 'other';
}

/** Returns true if a channel has been actively programmed from its default. */
export function isChannelProgrammed(ch: Channel): boolean {
  if (ch.chaserConfig.isPlaying || ch.chaserConfig.stepsCount > 1) return true;
  return ch.chaserConfig.stepValues.some((v) => v !== ch.defaultValue);
}

// ─── Fingerprinting ───────────────────────────────────────────────────────────

/**
 * Timing part of a channel fingerprint: step/fade durations, step count,
 * playing state and the effect-editor fields (`stepLengths`, `playback`,
 * `cycle`). Fixtures with equal values but different step timing must not
 * share one row, since the row keeps only one chaser config.
 */
function chaserTimingKey(s: PresetChannelSnapshot): string {
  const c = s.chaserConfig;
  if (!c) return '';
  const d = (x: { mode: string; timeMs: number; beatValue: number; beatOffset: number } | undefined) =>
    x ? `${x.mode}/${x.timeMs}/${x.beatValue}/${x.beatOffset}` : '';
  return [c.stepsCount, c.isPlaying ? 1 : 0, d(c.stepDuration), d(c.fadeDuration),
    (c.stepLengths ?? []).join(','), c.playback ?? 'loop', c.cycle ?? 0].join(';');
}

/**
 * Builds a stable key for grouping channel snapshots.
 * Fixtures with identical category values (and step timing) share one row.
 */
export function getChannelFingerprint(snapshots: PresetChannelSnapshot[]): string {
  return snapshots
    .map((s) => `${s.channelIndex}:${s.channelType}:${s.stepValues.join(',')}:${chaserTimingKey(s)}`)
    .sort()
    .join('|');
}

// ─── Modifier serialisation ───────────────────────────────────────────────────

/**
 * Snapshots a live modifier (deep copy). Presets no longer store modifiers
 * (they store `Effect` snapshots, see `preset-effects.ts`); kept for the
 * pinned-modifiers store.
 */
export function snapshotEffect(m: ModifierInstance): ModifierInstance {
  const snap = cloneModifier(m);
  snap.targetFixtureIds = [...(m.targetFixtureIds ?? [])];
  return snap;
}
