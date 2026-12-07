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
 * Wiring: the groups (every motion/texture effect of the selection), the
 * fixtures and edits come from `useActiveEffect()`; each group's second
 * label line names its fixtures (`fixture-set-label.ts`, shared with the
 * presets) whenever it does not cover exactly the selection. The steps come
 * from the edited channels (re-read on every
 * channel revision so drags show live); auto-open (rules 18/19) runs in the
 * editor store's reducer, fed by `useActiveEffectSync` — this host only
 * reads `timelineOpen` and never closes the timeline itself (rule 22).
 *
 * Height: at most a third of the canvas area by default (the lanes scroll
 * beyond it, so fixtures stay reachable); the grip on the timeline's top
 * edge resizes it between `MIN_TIMELINE_PX` and the full canvas height —
 * kept for the session (`effectEditorStore.timelineHeight`).
 *
 * All channels (header toggle, selections with more than one channel
 * category): every further programmed category of the selection is added
 * with its own steps and groups (`others`), read-only here; categories with
 * only default values stay hidden (`programmedCategories`). A press there
 * makes the panel open that category (`requestCategory`).
 * The host is always mounted on the project page, so it also installs the
 * Delete/Backspace gate of the Motion/Texture tabs (`effect-delete-key.ts`).
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { useEffectEditorStore } from '~/stores/effect-editor-store';
import { useActiveEffect } from '~/composables/effects/use-active-effect';
import { inCategory, representativeChaser } from '~/composables/effects/active-effect-core';
import { useEffectClock } from '~/composables/effects/use-effect-clock';
import { useHistory } from '~/components/engine/composables/use-history';
import { createEffect } from '~/utils/effects/defaults';
import { deleteElement } from '~/utils/effects/effect-edits';
import { effectsForSelection, findEffectForSelection } from '~/utils/effects/effect-identity';
import { computeTimelineLayout, groupsInput } from '~/utils/effects/timeline-layout';
import type { TimelineCategoryInput } from '~/utils/effects/timeline-layout';
import type { Effect } from '~/utils/effects/types';
import { CHANNEL_CATEGORIES, getAvailableCategories } from '~/utils/engine/channel-categories';
import { programmedCategories } from '~/utils/effects/programmed-categories';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import { effectMembersLabel } from '~/utils/engine/fixture-set-label';
import { useEffectDeleteKey } from './effect-delete-key';
import { stepColors } from './step-colors';
import { TIMELINE_LEFT_PX, TIMELINE_RIGHT_PX } from './timeline-geometry';
import type { TimelineData, TimelineEditPort } from './timeline-port';
import { useTimelineSteps } from './use-timeline-steps';
import EffectTimeline from './EffectTimeline.vue';
import TimelineButton from './TimelineButton.vue';

const engineStore = useEngineStore();
const editor = useEffectEditorStore();
const { effectId, timelineOpen, activeTab, allChannels, timelineHeight } = storeToRefs(editor);

// ── Height ───────────────────────────────────────────────────────────────────

/** Smallest timeline height in px (header, ruler and a lane stay visible). */
const MIN_TIMELINE_PX = 140;
/** Room kept free above the timeline when it is dragged to full height. */
const TOP_ROOM_PX = 16;

/** Marker inside the canvas area; its parent is measured. */
const anchorRef = ref<HTMLElement | null>(null);
/** Height of the canvas area in px (0 until measured). */
const areaHeight = ref(0);
let areaObserver: ResizeObserver | null = null;
onMounted(() => {
  const area = anchorRef.value?.parentElement;
  if (!area || typeof ResizeObserver === 'undefined') return;
  areaObserver = new ResizeObserver(() => { areaHeight.value = area.clientHeight; });
  areaObserver.observe(area);
  areaHeight.value = area.clientHeight;
});
onBeforeUnmount(() => areaObserver?.disconnect());

/** Largest allowed height: the canvas area minus the bottom offset and some room. */
const maxAllowed = computed(() => Math.max(MIN_TIMELINE_PX, areaHeight.value - 16 - TOP_ROOM_PX));

/** Height limit passed to the timeline: the dragged height, else a third of the area. */
const maxHeight = computed(() => {
  if (!(areaHeight.value > 0)) return null;
  const wanted = timelineHeight.value ?? areaHeight.value / 3;
  return Math.round(Math.min(maxAllowed.value, Math.max(MIN_TIMELINE_PX, wanted)));
});

/** Grip drag: clamp and keep the height. */
function onResize(px: number) {
  editor.setTimelineHeight(Math.min(maxAllowed.value, Math.max(MIN_TIMELINE_PX, px)));
}
const { channelsRevision, sceneNodes, flatFixtures, effects } = storeToRefs(engineStore);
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
  void engineStore.channelValuesTick; // plain chaser configs: every value change
  const cat = active.category.value;
  return cat ? representativeChaser(active.fixtures.value, cat) : null;
});

/** Fixture display names by id (group labels). */
const fixtureNames = computed(() => new Map(flatFixtures.value.map(f => [f.id, f.name] as const)));

/**
 * Second label line of an effect group: which fixtures it has. Null when it
 * covers exactly the selection (nothing to tell apart).
 */
function groupLabel(effect: Effect, selected: ReadonlySet<string | number>): string | null {
  return effectMembersLabel(effect.fixtureIds, selected, id => fixtureNames.value.get(id), sceneNodes.value);
}

/**
 * Channel categories the timeline can show, in panel order: the edited one
 * and every other category of the selection that is programmed (default-only
 * categories stay hidden).
 */
const availableCategories = computed<ChannelCategoryKey[]>(() => {
  void channelsRevision.value;
  void history.version.value;
  void engineStore.channelValuesTick; // plain chaser configs: every value change
  const fixtures = active.fixtures.value;
  const counts = getAvailableCategories(fixtures);
  const programmed = programmedCategories(fixtures, effects.value);
  const cat = active.category.value;
  return CHANNEL_CATEGORIES.map(c => c.id).filter(id => (counts[id] ?? 0) > 0 && (id === cat || programmed.has(id)));
});

/** One further category shown with "all channels". */
interface OtherCategory {
  input: TimelineCategoryInput;
  effects: { motion: Effect[]; texture: Effect[] };
  stepColors: string[];
}

/** The further categories while "all channels" is on (read-only rows below the edited one). */
const others = computed<OtherCategory[]>(() => {
  void channelsRevision.value;
  void history.version.value;
  void engineStore.channelValuesTick; // plain chaser configs: every value change
  const cat = active.category.value;
  if (!allChannels.value || !cat || availableCategories.value.length < 2) return [];
  const ids = active.fixtures.value.map(f => f.id);
  return availableCategories.value.filter(c => c !== cat).map((c) => {
    const fixtures = active.fixtures.value.filter(f => f.channels.some(ch => inCategory(c, ch.type, ch.role)));
    const chaser = representativeChaser(fixtures, c);
    const groups = {
      motion: effectsForSelection(effects.value, c, 'motion', ids),
      texture: effectsForSelection(effects.value, c, 'texture', ids),
    };
    const stepsEffect = findEffectForSelection(effects.value, c, 'steps', ids).effect;
    return {
      input: { category: c, steps: chaser, groups: groupsInput(groups) },
      effects: groups,
      stepColors: stepColors(fixtures, chaser?.stepsCount ?? 0, (t, r) => inCategory(c, t, r), stepsEffect),
    };
  });
});

/** Everything the timeline renders. */
const data = computed<TimelineData | null>(() => {
  const cat = active.category.value;
  if (!cat) return null;
  const chaser = steps.value;
  const ids = active.fixtures.value.map(f => f.id);
  const selected = new Set(ids);
  const groupEffects: Record<string, Effect> = {};
  const groupLabels: Record<string, string> = {};
  for (const layer of ['motion', 'texture'] as const) {
    const list = active.groups.value[layer];
    // An empty layer: one placeholder group (the first edit creates the effect).
    if (list.length === 0) groupEffects[`${layer}:new`] = createEffect(cat, layer, ids, 'new');
    for (const e of list) {
      groupEffects[`${layer}:${e.id}`] = e;
      const label = groupLabel(e, selected);
      if (label) groupLabels[`${layer}:${e.id}`] = label;
    }
  }
  // Further categories (all channels): their groups by prefixed key.
  const stepColorsByCategory: Record<string, string[]> = {};
  for (const o of others.value) {
    const c = o.input.category;
    stepColorsByCategory[c] = o.stepColors;
    for (const layer of ['motion', 'texture'] as const) {
      if (o.effects[layer].length === 0) groupEffects[`${c}/${layer}:new`] = createEffect(c, layer, ids, 'new');
      for (const e of o.effects[layer]) {
        groupEffects[`${c}/${layer}:${e.id}`] = e;
        const label = groupLabel(e, selected);
        if (label) groupLabels[`${c}/${layer}:${e.id}`] = label;
      }
    }
  }
  return {
    groupEffects,
    groupLabels,
    steps: chaser,
    stepColors: stepColors(active.fixtures.value, chaser?.stepsCount ?? 0, (t, r) => inCategory(cat, t, r), active.stepsEffect.value),
    stepColorsByCategory,
    category: cat,
    categories: availableCategories.value,
    bpm: engineStore.engine.globalBpm.value,
  };
});

const layout = computed(() => {
  const d = data.value;
  if (!d) return null;
  return computeTimelineLayout({
    category: d.category,
    groups: groupsInput(active.groups.value),
    steps: d.steps,
    others: others.value.map(o => o.input),
    // Categories stay in panel order; the edited one does not jump to the top.
    order: availableCategories.value,
    activeLayer: activeTab.value,
    bpm: d.bpm,
  });
});

/** Live playhead from the engine clock (only computed while shown). */
const { playhead } = useEffectClock(() => {
  const d = data.value;
  const l = layout.value;
  return showTimeline.value && d && l ? { layout: l, steps: d.steps } : null;
});

/** Steps edits on the edited channels (one undo step per action); gradients live on the steps effect. */
const stepsPort = useTimelineSteps(() => active.fixtures.value, () => active.category.value, () => active.stepsEffect.value);

/** Edit port: effect edits through `useActiveEffect` (split/create on first edit), aimed at a group's effect. */
const port: TimelineEditPort = {
  effect: {
    preview: (edit, target) => active.preview(edit, target),
    commitPreview: description => active.commitPreview(description),
    cancelPreview: () => active.cancelPreview(),
    update: (mutator, description, target) => active.update(mutator, description, target),
  },
  steps: stepsPort,
};

/** Effect id of the group holding element `id` of `layer`, or null. */
function groupOfElement(layer: 'motion' | 'texture', id: string): string | null {
  return active.groups.value[layer].find(e => e[layer].items.some(it => it.id === id))?.id ?? null;
}

/**
 * Rule 29 gate: on the Motion/Texture tab Delete/Backspace deletes the
 * selected element (or nothing) and never reaches the page's fixture delete.
 */
useEffectDeleteKey(
  () => editor.state,
  (layer, id) => active.update(e => deleteElement(e, layer, id), layer === 'motion' ? 'Delete Segment' : 'Delete Texture', groupOfElement(layer, id)),
);

/** Placement relative to the canvas area and the panel. */
const placement = { left: `${TIMELINE_LEFT_PX}px`, right: `${TIMELINE_RIGHT_PX}px` };
const buttonPlacement = { right: `${TIMELINE_RIGHT_PX}px` };
</script>

<template>
  <!-- Zero-size marker: its parent (the canvas area) sets the height limit. -->
  <span ref="anchorRef" aria-hidden="true" class="pointer-events-none absolute size-0" />
  <Transition name="tl-slide">
    <div
      v-if="showTimeline && data && layout"
      class="pointer-events-auto absolute bottom-4 z-20"
      :style="placement"
      data-effect-timeline
      data-testid="effect-timeline-overlay"
    >
      <EffectTimeline :layout="layout" :data="data" :playhead="playhead" :port="port" :max-height="maxHeight" @resize="onResize" />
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
