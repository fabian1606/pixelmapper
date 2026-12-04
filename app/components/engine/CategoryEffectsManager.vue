<script setup lang="ts">
/**
 * Effect section of a category in the properties panel (approved UX 1A):
 * the mode switch Steps | Motion | Texture at the very top (counter from
 * two elements, "Motion 2"), then the active tab. Tab and selection live in
 * the effect-editor store (remembered selection per tab, Grundgesetz);
 * Steps edit the channels' chasers, Motion and Texture the `Effect` via
 * `useActiveEffect`.
 *
 * Under the switch, the change bar (`LayerSourceBar`) names the layer that
 * supplies the edited slot (tab layer + category on the edited fixtures)
 * and offers update / save / discard once it is edited; it takes no space
 * when no layer supplies the slot.
 *
 * Delete/Backspace while the panel has focus deletes the selected element
 * (rule 29; the last step stays) and never reaches the page's fixture
 * delete. Text fields keep their keys; the curve and envelope editors stop
 * the key themselves.
 */
import { computed, inject } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { EffectEngine } from '~/utils/engine/engine';
import { useSidebarLock } from '~/utils/engine/composables/use-sidebar-lock';
import { useEngineStore } from '~/stores/engine-store';
import { deleteStep } from '~/utils/effects/step-edits';
import { getStepGradient, shiftGradientSteps } from '~/utils/effects/gradient';
import type { EffectLayer } from '~/utils/effects/types';

import { ScrollArea } from '@/components/ui/scroll-area';

import StepsTab from './effect-panel/StepsTab.vue';
import MotionTab from './effect-panel/MotionTab.vue';
import TextureTab from './effect-panel/TextureTab.vue';
import LayerSourceBar from './effect-panel/LayerSourceBar.vue';
import { useEffectPanelActions } from './effect-panel/use-effect-panel-actions';
import { useChaserHistory } from './composables/use-chaser-history';
import { useChaserSteps } from './composables/use-chaser-steps';
import { useTimelineSteps } from './effect-timeline/use-timeline-steps';

const props = defineProps<{
  fixtures: Fixture[];
  activeTab: ChannelCategoryKey;
}>();

const emit = defineEmits<{
  (e: 'change'): void;
}>();

const effectEngine = inject<EffectEngine>('effectEngine');
const engineStore = useEngineStore();
const { active, editor, deleteSelected } = useEffectPanelActions();

/** Steps edits re-render the output right away. */
function handleChange() {
  emit('change');
  engineStore.flushEngineOutput?.();
}

// Keeps the sidebar open while a dropdown of the panel is open.
const { lock, unlock } = useSidebarLock();
function handleDropdownOpenChange(open: boolean) {
  if (open) lock();
  else unlock();
}

// ── Steps (chasers of the edited channels) ─────────────────────────────────

const historyTools = useChaserHistory(props, effectEngine);
const { activeChaserConfig, setActiveStep, addStep, setPlayback, updateTiming } = useChaserSteps(props, effectEngine, historyTools, handleChange);
/** Same steps path as the timeline (sync, one undo step per action; gradients follow). */
const stepsPort = useTimelineSteps(() => props.fixtures, () => props.activeTab, () => active.stepsEffect.value);

/** Deletes the edited step (rule 29: the last step stays); later gradients move down with their steps. */
function deleteActiveStep() {
  const { stepsCount, activeEditStep } = activeChaserConfig.value;
  if (stepsCount <= 1) return;
  stepsPort.commit('Delete Step', c => deleteStep({ ...c, stepsCount }, activeEditStep), e => shiftGradientSteps(e, activeEditStep, -1));
  handleChange();
}

/**
 * Whether the sidebar shows the channel controls below: Steps tab only, and
 * not while the edited step is a gradient (the GRADIENT group edits its
 * stops instead; writing the channels directly would be re-baked away).
 */
const showsChannels = computed(() => {
  if (editor.activeTab !== 'steps') return false;
  const effect = active.stepsEffect.value;
  return !effect || !getStepGradient(effect, activeChaserConfig.value.activeEditStep);
});

// ── Tabs ─────────────────────────────────────────────────────────────────

const TABS: { value: EffectLayer; label: string }[] = [
  // UI label "Values" for the 'steps' layer (preset-layers plan L10; the key stays).
  { value: 'steps', label: 'Values' },
  { value: 'motion', label: 'Motion' },
  { value: 'texture', label: 'Texture' },
];

const tab = computed(() => editor.activeTab);

/**
 * Switches the tab (rule 12: the remembered selection comes back). With no
 * remembered selection the first element is selected, so the properties
 * show right away.
 */
function selectTab(layer: EffectLayer) {
  editor.selectTab(layer);
  if (layer !== 'steps' && !editor.selection) {
    const first = editor.state.elements[layer][0];
    if (first) editor.select(layer, first);
  }
}

// ── Delete key (rule 29) ───────────────────────────────────────────────────

/** Whether the key comes from a text field (typing a Backspace). */
function isTextInput(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
}

/** Delete/Backspace inside the panel: delete the selected element, never a fixture. */
function onKeydown(event: KeyboardEvent) {
  if ((event.key !== 'Delete' && event.key !== 'Backspace') || isTextInput(event.target)) return;
  event.preventDefault();
  event.stopPropagation();
  if (tab.value === 'steps') deleteActiveStep();
  else deleteSelected(tab.value);
}

defineExpose({
  activeChaserConfig,
  /** Active tab. */
  layerMode: tab,
  /** Whether the sidebar shows the channel faders (Steps, solid step). */
  showsChannels,
});
</script>

<template>
  <div
    class="flex flex-col border-b border-border bg-background outline-none"
    :class="tab !== 'steps' ? 'flex-1 min-h-0' : ''"
    tabindex="-1"
    data-effect-panel
    @keydown="onKeydown"
  >
    <!-- Mode switch (always the highest level) -->
    <div class="px-4 pt-3 pb-3">
      <div class="flex items-center justify-center p-1 bg-muted rounded-md border border-border" role="tablist">
        <button
          v-for="t in TABS"
          :key="t.value"
          role="tab"
          :aria-selected="tab === t.value"
          :data-tab="t.value"
          class="flex-1 flex items-center justify-center gap-1 text-xs font-semibold py-1.5 rounded-sm transition-all duration-200"
          :class="tab === t.value ? 'bg-background text-foreground shadow-sm ring-1 ring-border' : 'text-muted-foreground hover:text-foreground'"
          @click="selectTab(t.value)"
        >
          {{ t.label }}
          <span v-if="editor.counts[t.value] > 1" class="text-[10px] font-medium text-muted-foreground tabular-nums" data-tab-count>{{ editor.counts[t.value] }}</span>
        </button>
      </div>
    </div>

    <!-- Change bar: layer that supplies this slot (nothing when none) -->
    <LayerSourceBar
      :fixtures="fixtures"
      :category="activeTab"
      :layer="tab"
      class="mx-4 mb-3"
    />

    <div v-if="tab === 'steps'" class="px-4 pb-3">
      <StepsTab
        :chaser="activeChaserConfig"
        :fixtures="fixtures"
        :category="activeTab"
        @update-timing="updateTiming"
        @set-playback="setPlayback"
        @set-active-step="setActiveStep"
        @add-step="addStep"
        @delete-active-step="deleteActiveStep"
        @dropdown-open-change="handleDropdownOpenChange"
      />
    </div>

    <ScrollArea v-else class="flex-1 min-h-0">
      <div class="px-4 pb-4">
        <MotionTab v-if="tab === 'motion'" @dropdown-open-change="handleDropdownOpenChange" />
        <TextureTab v-else @dropdown-open-change="handleDropdownOpenChange" />
      </div>
    </ScrollArea>
  </div>
</template>
