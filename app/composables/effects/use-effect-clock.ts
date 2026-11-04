/**
 * Live playhead of the effect timeline (plan §4.4, Phase 3 item 1).
 *
 * Reads the engine's tempo layers via `EffectEngine.clockAt()` (the last
 * frame's clock, extrapolated incl. the speed multiplier) and recomputes the
 * playhead at most once per animation frame. It never
 * runs its own clock and does not take over `engine.onFrame` (the engine
 * store owns that callback). Pauses while the document is hidden. All math
 * lives in `~/utils/effects/timeline-playhead.ts`.
 */
import { onBeforeUnmount, onMounted, shallowRef } from 'vue';
import type { ShallowRef } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import type { ChannelChaserConfig } from '~/utils/engine/types';
import type { TimelineLayout } from '~/utils/effects/timeline-layout';
import { computePlayhead } from '~/utils/effects/timeline-playhead';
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

  /** One animation frame: sample, extrapolate, recompute. */
  function tick() {
    raf = requestAnimationFrame(tick);
    if (typeof document !== 'undefined' && document.hidden) return;
    const src = source();
    if (!src) {
      playhead.value = null;
      return;
    }
    // Engine tempo layers, extrapolated from the last frame (incl. speed
    // multiplier): beat-unit layers follow the effective beat, ms-unit
    // layers the speed time — exactly what the engine renders effects with.
    const c = store.engine.clockAt();
    const clock: ClockReading = { beatTime: c.beatTime, timeMs: c.speedTimeMs };
    playhead.value = computePlayhead(src.layout, src.effect, src.steps, clock);
  }

  onMounted(() => { raf = requestAnimationFrame(tick); });
  onBeforeUnmount(() => cancelAnimationFrame(raf));
  return { playhead };
}
