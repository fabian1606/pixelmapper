/**
 * Live playhead of the effect timeline (plan §4.4, Phase 3 item 1).
 *
 * Reads the engine's clock from the last frame message
 * (`EffectEngine.lastBeatTime` / `lastElapsedMs`, set before `onFrame`
 * runs), extrapolates it to the current animation frame at the global BPM
 * and recomputes the playhead at most once per animation frame. It never
 * runs its own clock and does not take over `engine.onFrame` (the engine
 * store owns that callback). Pauses while the document is hidden. All math
 * lives in `~/utils/effects/timeline-playhead.ts`.
 */
import { onBeforeUnmount, onMounted, shallowRef } from 'vue';
import type { ShallowRef } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import type { TimelineLayout } from '~/utils/effects/timeline-layout';
import { computePlayhead, extrapolateClock } from '~/utils/effects/timeline-playhead';
import type { ClockReading, TimelinePlayhead } from '~/utils/effects/timeline-playhead';
import type { Effect } from '~/utils/effects/types';

/** What the playhead is computed for (null = no effect shown). */
export interface EffectClockSource {
  layout: TimelineLayout;
  effect: Pick<Effect, 'motion' | 'texture'>;
  steps: ChannelChaserConfig | null;
}

/**
 * Reactive playhead of `source()`; null while no effect is shown. Call from
 * a component's setup (uses mount hooks).
 */
export function useEffectClock(source: () => EffectClockSource | null): { playhead: ShallowRef<TimelinePlayhead | null> } {
  const store = useEngineStore();
  const playhead = shallowRef<TimelinePlayhead | null>(null);
  let raf = 0;
  // Last engine frame seen and when it arrived (main-thread time).
  let frame: ClockReading = { beatTime: 0, timeMs: 0 };
  let frameAt = 0;

  /** One animation frame: sample, extrapolate, recompute. */
  function tick(now: number) {
    raf = requestAnimationFrame(tick);
    if (typeof document !== 'undefined' && document.hidden) return;
    const src = source();
    if (!src) {
      playhead.value = null;
      return;
    }
    const { engine } = store;
    if (engine.lastBeatTime !== frame.beatTime || engine.lastElapsedMs !== frame.timeMs) {
      frame = { beatTime: engine.lastBeatTime, timeMs: engine.lastElapsedMs };
      frameAt = now;
    }
    const clock = extrapolateClock(frame, now - frameAt, engine.globalBpm.value);
    playhead.value = computePlayhead(src.layout, src.effect, src.steps, clock);
  }

  onMounted(() => { raf = requestAnimationFrame(tick); });
  onBeforeUnmount(() => cancelAnimationFrame(raf));
  return { playhead };
}
