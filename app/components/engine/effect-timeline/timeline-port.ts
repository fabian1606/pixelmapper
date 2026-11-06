/**
 * What the timeline needs from the outside (data in, edits out). The host
 * (`EffectTimelineHost.vue`) builds it from `useActiveEffect()` and the
 * channel steps helper; tests pass fakes. Keeping this seam narrow lets
 * `EffectTimeline.vue` render and edit without knowing how effects are
 * resolved, split or stored.
 */
import type { ChannelChaserConfig } from '~/utils/engine/types';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Effect } from '~/utils/effects/types';
import type { TimelineStepsPort } from './use-timeline-steps';

/**
 * Effect (motion/texture) edits: previews during drags, one commit per
 * action. `target` names the group's effect (null = the placeholder group:
 * the edit creates the effect).
 */
export interface TimelineEffectPort {
  /** Shows the edited effect live without history (drag frame; edit of the drag-start effect). */
  preview(edit: (base: Effect) => Effect, target?: string | null): void;
  /** Commits the running preview as one undo step. */
  commitPreview(description: string): void;
  /** Drops the running preview (Esc). */
  cancelPreview(): void;
  /** One-shot edit (create, delete) as one undo step. */
  update(next: (current: Effect) => Effect, description: string, target?: string | null): void;
}

/** Edit side of the timeline. */
export interface TimelineEditPort {
  effect: TimelineEffectPort;
  steps: TimelineStepsPort;
}

/** Data side of the timeline. */
export interface TimelineData {
  /**
   * Effect behind each motion/texture group, by `TimelineLayer.key`; the
   * placeholder group of an empty layer gets a blank effect.
   */
  groupEffects: Record<string, Effect>;
  /**
   * Second label line per group key: which fixtures the effect has ("Front",
   * "Robe Pixel 8", "3 of 5"). Absent = the group covers the whole selection.
   */
  groupLabels?: Record<string, string>;
  /** Representative steps chaser of the edited channels (null = no steps channels). */
  steps: ChannelChaserConfig | null;
  /** CSS colour per step (swatches, tint). */
  stepColors: string[];
  /** Step colours of the further categories (all channels), by category. */
  stepColorsByCategory?: Record<string, string[]>;
  /** The edited (panel) category. */
  category?: ChannelCategoryKey;
  /** Every channel category of the selection (the all-channels toggle shows from two). */
  categories?: ChannelCategoryKey[];
  /** Global BPM. */
  bpm: number;
}
