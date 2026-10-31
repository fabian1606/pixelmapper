/**
 * What the timeline needs from the outside (data in, edits out). The host
 * (`EffectTimelineHost.vue`) builds it from `useActiveEffect()` and the
 * channel steps helper; tests pass fakes. Keeping this seam narrow lets
 * `EffectTimeline.vue` render and edit without knowing how effects are
 * resolved, split or stored.
 */
import type { ChannelChaserConfig } from '~/utils/engine/types';
import type { Effect } from '~/utils/effects/types';
import type { TimelineStepsPort } from './use-timeline-steps';

/** Effect (motion/texture) edits: previews during drags, one commit per action. */
export interface TimelineEffectPort {
  /** Shows the edited effect live without history (drag frame; edit of the drag-start effect). */
  preview(edit: (base: Effect) => Effect): void;
  /** Commits the running preview as one undo step. */
  commitPreview(description: string): void;
  /** Drops the running preview (Esc). */
  cancelPreview(): void;
  /** One-shot edit (create, delete) as one undo step. */
  update(next: (current: Effect) => Effect, description: string): void;
}

/** Edit side of the timeline. */
export interface TimelineEditPort {
  effect: TimelineEffectPort;
  steps: TimelineStepsPort;
}

/** Data side of the timeline. */
export interface TimelineData {
  /** Shown effect; a blank effect when none exists yet (steps only). */
  effect: Effect;
  /** Representative steps chaser of the edited channels (null = no steps channels). */
  steps: ChannelChaserConfig | null;
  /** CSS colour per step (swatches, tint). */
  stepColors: string[];
  /** Global BPM. */
  bpm: number;
}
