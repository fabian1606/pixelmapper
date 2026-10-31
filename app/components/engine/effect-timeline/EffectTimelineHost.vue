<script setup lang="ts">
/**
 * Mount point of the effect timeline and its button (plan §4.4/§4.5).
 *
 * Placement (approved T-A / B-B, D9): an overlay in the canvas area —
 * `absolute bottom-4`, from the canvas' left edge to 12 px left of the
 * floating properties panel, on the panel surface, above the Raw/2D/3D
 * switcher. It never takes layout space, so the canvas is neither moved nor
 * shrunk. It slides out of the panel to the left and back.
 *
 * Wiring: the shown effect, its fixtures and edits come from
 * `useActiveEffect()`; the steps from the edited channels (re-read on every
 * channel revision so drags show live); auto-open (rules 18/19) runs in the
 * editor store's reducer, fed by `useActiveEffectSync` — this host only
 * reads `timelineOpen` and never closes the timeline itself (rule 22).
 * The host is always mounted on the project page, so it also installs the
 * Delete/Backspace gate of the Motion/Texture tabs (`effect-delete-key.ts`).
 */
import { computed } from 'vue';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useActiveEffect } from '~/composables/effects/use-active-effect';
import { inCategory, representativeChaser } from '~/composables/effects/active-effect-core';
import { useEffectClock } from '~/composables/effects/use-effect-clock';
import { useHistory } from '~/components/engine/composables/use-history';
import { createEffect } from '~/utils/effects/defaults';
import { deleteElement } from '~/utils/effects/effect-edits';
import { computeTimelineLayout } from '~/utils/effects/timeline-layout';
import { useEffectDeleteKey } from './effect-delete-key';
import { stepColors } from './step-colors';
import { TIMELINE_LEFT_PX, TIMELINE_RIGHT_PX } from './timeline-geometry';
import type { TimelineData, TimelineEditPort } from './timeline-port';
import { useTimelineSteps } from './use-timeline-steps';
import EffectTimeline from './EffectTimeline.vue';
import TimelineButton from './TimelineButton.vue';

const engineStore = useEngineStore();
const editor = useEffectEditorStore();
const { effectId, timelineOpen, activeTab } = storeToRefs(editor);
const { channelsRevision } = storeToRefs(engineStore);
const history = useHistory();
const active = useActiveEffect();

/** An effect panel is open (the panel shows a category on a selection). */
const panelOpen = computed(() => effectId.value !== null && active.category.value !== null);
const showTimeline = computed(() => panelOpen.value && timelineOpen.value);
const showButton = computed(() => panelOpen.value && !timelineOpen.value);

/**
 * Representative steps chaser, re-read whenever the channels change
 * (channels are non-reactive; drags and undo bump the revisions).
 */
const steps = computed(() => {
  void channelsRevision.value;
  void history.version.value;
  const cat = active.category.value;
  return cat ? representativeChaser(active.fixtures.value, cat) : null;
});

/** Everything the timeline renders. */
const data = computed<TimelineData | null>(() => {
  const cat = active.category.value;
  if (!cat) return null;
  const chaser = steps.value;
  return {
    // Steps-only selections have no Effect yet: draw empty motion/texture.
    effect: active.effect.value ?? createEffect(cat, active.fixtures.value.map(f => f.id), effectId.value ?? 'pending'),
    steps: chaser,
    stepColors: stepColors(active.fixtures.value, chaser?.stepsCount ?? 0, (t, r) => inCategory(cat, t, r), active.effect.value),
    bpm: engineStore.engine.globalBpm.value,
  };
});

const layout = computed(() => {
  const d = data.value;
  return d ? computeTimelineLayout({ effect: d.effect, steps: d.steps, activeLayer: activeTab.value, bpm: d.bpm }) : null;
});

/** Live playhead from the engine clock (only computed while shown). */
const { playhead } = useEffectClock(() => {
  const d = data.value;
  const l = layout.value;
  return showTimeline.value && d && l ? { layout: l, effect: d.effect, steps: d.steps } : null;
});

/** Steps edits on the edited channels (one undo step per action). */
const stepsPort = useTimelineSteps(() => active.fixtures.value, () => active.category.value, () => active.effect.value);

/** Edit port: effect edits through `useActiveEffect` (split/create on first edit). */
const port: TimelineEditPort = {
  effect: {
    preview: edit => active.preview(edit),
    commitPreview: description => active.commitPreview(description),
    cancelPreview: () => active.cancelPreview(),
    update: (mutator, description) => active.update(mutator, description),
  },
  steps: stepsPort,
};

/**
 * Rule 29 gate: on the Motion/Texture tab Delete/Backspace deletes the
 * selected element (or nothing) and never reaches the page's fixture delete.
 */
useEffectDeleteKey(
  () => editor.state,
  (layer, id) => active.update(e => deleteElement(e, layer, id), layer === 'motion' ? 'Delete Segment' : 'Delete Texture'),
);

/** Placement relative to the canvas area and the panel. */
const placement = { left: `${TIMELINE_LEFT_PX}px`, right: `${TIMELINE_RIGHT_PX}px` };
const buttonPlacement = { right: `${TIMELINE_RIGHT_PX}px` };
</script>

<template>
  <Transition name="tl-slide">
    <div
      v-if="showTimeline && data && layout"
      class="pointer-events-auto absolute bottom-4 z-20"
      :style="placement"
      data-effect-timeline
      data-testid="effect-timeline-overlay"
    >
      <EffectTimeline :layout="layout" :data="data" :playhead="playhead" :port="port" />
    </div>
  </Transition>
  <div
    v-if="showButton"
    class="pointer-events-auto absolute bottom-4 z-20"
    :style="buttonPlacement"
    data-effect-timeline
  >
    <TimelineButton @open="editor.openTimeline()" />
  </div>
</template>

<style scoped>
/* Slides out of the panel to the left (revealed from the right edge) and back. */
.tl-slide-enter-active,
.tl-slide-leave-active {
  transition: clip-path 220ms ease-out, opacity 220ms ease-out, transform 220ms ease-out;
}
.tl-slide-enter-from,
.tl-slide-leave-to {
  clip-path: inset(0 0 0 100% round 16px);
  opacity: 0.4;
  transform: translateX(12px);
}
.tl-slide-enter-to,
.tl-slide-leave-from {
  clip-path: inset(0 0 0 0 round 16px);
}
</style>
