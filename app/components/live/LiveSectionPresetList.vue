<script setup lang="ts">
import { computed, ref } from 'vue';
import { Eye, EyeOff, GripVertical } from 'lucide-vue-next';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { useHistory } from '~/components/engine/composables/use-history';
import { usePresetRename } from '~/components/engine/presets/use-preset-rename';
import type { LiveSection } from '~/utils/live/types';
import { resolveSectionSource } from '~/utils/live/sections';
import { SECTION_SOURCE_LIST_TITLES } from '~/utils/live/sections';
import {
  arrangementSummary,
  buttonChoices,
  movePresetInOrder,
  placeAtVisiblePosition,
  togglePresetHidden,
} from '~/utils/live/section-arrangement';
import { layerLitState } from '~/composables/live-ops/layer-lit';
import LiveSectionAssignMenu from './LiveSectionAssignMenu.vue';
import LiveSectionListHeader from './LiveSectionListHeader.vue';
import LiveSectionPresetName from './LiveSectionPresetName.vue';

/**
 * Arrangement list of an automatic section source ("all presets", variants,
 * layers): every preset the source lists, in slot order. Rows can be dragged
 * to reorder and hidden with the eye; hidden presets get no button. A
 * double-click on a name renames the preset / layer itself; a right-click
 * puts a preset on a chosen button. The list stays
 * automatic — new presets appear at the end.
 */
const props = defineProps<{
  section: LiveSection;
}>();

const emit = defineEmits<{
  /** Patch for the section (`presetOrder` and / or `hiddenPresetIds`). */
  change: [patch: Pick<LiveSection, 'presetOrder' | 'hiddenPresetIds'>];
}>();

const engineStore = useEngineStore();
const { savedPresets } = storeToRefs(engineStore);
/** Inline rename of the listed preset / layer (renames the preset itself). */
const rename = usePresetRename({ savedPresets, history: useHistory() });

/** Slots of the source in the section's order, hidden ones included. */
const orderedSlots = computed(() => resolveSectionSource(props.section.source, {
  savedPresets: engineStore.savedPresets,
  selectedPresetId: engineStore.selectedPresetId,
  fixtures: engineStore.flatFixtures,
  layerSlot: props.section.layerSlot,
  // Only shown while the section lists everything (`pick` 'all'), so `pick` is not passed.
  activeLayerIds: layerLitState().activeIds,
  presetOrder: props.section.presetOrder,
}));

/** Fixed leading slots (the "Preset" slot of a layers section): they take a button but cannot be arranged. */
const pinnedCount = computed(() => orderedSlots.value.filter(s => s.clearsLayerSlot).length);

/** One row per arrangeable preset, with the number of the button it lands on (null = hidden). */
const rows = computed(() => {
  const hidden = new Set(props.section.hiddenPresetIds ?? []);
  let position = pinnedCount.value;
  return orderedSlots.value
    .filter(s => !s.clearsLayerSlot)
    .map((s) => {
      const isHidden = hidden.has(s.preset.id);
      return {
        id: s.preset.id,
        preset: s.preset,
        hidden: isHidden,
        position: isHidden ? null : ++position,
      };
    });
});

/** Why the list is empty, per source (said once, in the list). */
const EMPTY_HINTS: Partial<Record<LiveSection['source'], string>> = {
  'all-presets': 'No presets yet.',
  'preset-variants': 'No preset is active.',
  layers: 'No layers of this kind yet.',
  'layer-variants': 'No layer of this kind is active.',
};

const hiddenCount = computed(() => rows.value.filter(r => r.hidden).length);
const visibleRows = computed(() => rows.value.filter(r => !r.hidden));
/** "4 of 8 buttons · 1 hidden" (pinned slots count as taken buttons). */
const summary = computed(() =>
  arrangementSummary(pinnedCount.value + visibleRows.value.length, hiddenCount.value, props.section.members.length));
/** Buttons a row can be assigned to by right-click. */
const buttons = computed(() =>
  buttonChoices(visibleRows.value.map(r => r.preset.name), pinnedCount.value, props.section.members.length));
/** Whether the section carries any arrangement that "Reset" would clear. */
const isArranged = computed(() => (props.section.presetOrder?.length ?? 0) > 0 || (props.section.hiddenPresetIds?.length ?? 0) > 0);

// ── Drag to reorder ──────────────────────────────────────────────────────────

const dragFromIdx = ref<number | null>(null);
const dragOverIdx = ref<number | null>(null);

function onDrop(toIdx: number) {
  const from = dragFromIdx.value;
  dragFromIdx.value = null;
  dragOverIdx.value = null;
  if (from === null || from === toIdx) return;
  const listedIds = rows.value.map(r => r.id);
  emit('change', { presetOrder: movePresetInOrder(listedIds, from, toIdx, props.section.presetOrder) });
}

// ── Assign to button (right-click) ───────────────────────────────────────────

/** Puts a preset on the given button: it moves there and is shown; the others move along. */
function assignToButton(presetId: string, button: number) {
  const hidden = new Set(props.section.hiddenPresetIds ?? []);
  const listedIds = placeAtVisiblePosition(rows.value.map(r => r.id), hidden, presetId, button - pinnedCount.value);
  const listed = new Set(listedIds);
  emit('change', {
    // Ordered ids that are not listed right now keep their order behind (see movePresetInOrder).
    presetOrder: [...listedIds, ...(props.section.presetOrder ?? []).filter(id => !listed.has(id))],
    hiddenPresetIds: (props.section.hiddenPresetIds ?? []).filter(id => id !== presetId),
  });
}

// ── Show / hide ──────────────────────────────────────────────────────────────

function toggleHidden(presetId: string) {
  emit('change', { hiddenPresetIds: togglePresetHidden(props.section.hiddenPresetIds, presetId) });
}

/** Back to the automatic list: natural order, nothing hidden. */
function reset() {
  emit('change', { presetOrder: [], hiddenPresetIds: [] });
}
</script>

<template>
  <div class="flex flex-col gap-1.5">
    <LiveSectionListHeader :title="SECTION_SOURCE_LIST_TITLES[section.source]" :summary="summary">
      <button
        v-if="isArranged"
        type="button"
        class="text-[10px] text-muted-foreground/70 hover:text-muted-foreground underline-offset-2 hover:underline"
        title="Back to the automatic order, show all"
        @click="reset"
      >
        Reset
      </button>
    </LiveSectionListHeader>
    <p v-if="section.source === 'layers'" class="text-[10px] text-muted-foreground/70 leading-snug">
      Button 1 is "Preset": it takes the layer back to the active preset.
    </p>
    <div v-if="rows.length === 0" class="text-[10px] text-muted-foreground/70 leading-snug">
      {{ EMPTY_HINTS[section.source] ?? 'Nothing to list right now.' }}
    </div>
    <div v-else class="flex flex-col gap-1">
      <LiveSectionAssignMenu
        v-for="(row, i) in rows"
        :key="row.id"
        :buttons="buttons"
        :current="row.position"
        @assign="(button) => assignToButton(row.id, button)"
      >
        <div
          class="flex items-center gap-1 text-[11px] rounded"
          :class="dragOverIdx === i ? 'border-t-2 border-primary' : ''"
          :draggable="rename.renamingId.value !== row.id"
          @dragstart="dragFromIdx = i"
          @dragover.prevent="dragOverIdx = i"
          @drop="onDrop(i)"
          @dragend="dragFromIdx = null; dragOverIdx = null"
        >
          <GripVertical class="size-3 shrink-0 text-muted-foreground/40 cursor-grab active:cursor-grabbing" />
          <span class="text-muted-foreground/60 w-4 tabular-nums shrink-0">{{ row.position ?? '–' }}</span>
          <LiveSectionPresetName :preset="row.preset" :rename="rename" :hidden="row.hidden" />
          <button
            type="button"
            class="shrink-0 p-1 rounded hover:bg-accent"
            :class="row.hidden ? 'text-muted-foreground/40' : 'text-muted-foreground'"
            :title="row.hidden ? 'Show in section' : 'Hide from section'"
            :aria-pressed="!row.hidden"
            @click="toggleHidden(row.id)"
          >
            <EyeOff v-if="row.hidden" class="size-3" />
            <Eye v-else class="size-3" />
          </button>
        </div>
      </LiveSectionAssignMenu>
    </div>
  </div>
</template>
