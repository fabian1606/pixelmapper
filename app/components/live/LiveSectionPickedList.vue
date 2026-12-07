<script setup lang="ts">
import { computed, ref } from 'vue';
import { GripVertical, Trash2 } from 'lucide-vue-next';
import { storeToRefs } from 'pinia';
import { useEngineStore } from '~/stores/engine-store';
import { useHistory } from '~/components/engine/composables/use-history';
import { usePresetRename } from '~/components/engine/presets/use-preset-rename';
import type { LiveSection } from '~/utils/live/types';
import { resolveSectionSource, SECTION_SOURCE_LIST_TITLES } from '~/utils/live/sections';
import { DEFAULT_LAYER_SLOT, layerPresetsOfSlot } from '~/utils/live/layer-section';
import {
  arrangementSummary,
  buttonChoices,
  placeAtVisiblePosition,
} from '~/utils/live/section-arrangement';
import LiveSectionAssignMenu from './LiveSectionAssignMenu.vue';
import LiveSectionListHeader from './LiveSectionListHeader.vue';
import LiveSectionPresetName from './LiveSectionPresetName.vue';

/**
 * Curated list of a section set to "Choose": the picked presets (source
 * 'selected-presets') or the picked layers (source 'layers' with
 * `pick: 'choose'`, behind the fixed "Preset" button) in slot order. Rows can be dragged to reorder,
 * removed, renamed by double-click and put on a button by right-click;
 * the picker below adds more.
 */
const props = defineProps<{
  section: LiveSection;
  /** What is picked: presets (`selectedPresetIds`) or layers (`selectedLayerIds`). */
  kind: 'presets' | 'layers';
}>();

const emit = defineEmits<{
  /** Patch for the section: the picked ids. */
  change: [patch: Pick<LiveSection, 'selectedPresetIds' | 'selectedLayerIds'>];
}>();

const engineStore = useEngineStore();
const { savedPresets } = storeToRefs(engineStore);
/** Inline rename (renames the preset / layer itself). */
const rename = usePresetRename({ savedPresets, history: useHistory() });

/** The picked ids of this list's kind. */
const pickedIds = computed(() =>
  (props.kind === 'layers' ? props.section.selectedLayerIds : props.section.selectedPresetIds) ?? []);
/** Buttons in front of the list: a layers section starts with its fixed "Preset" button. */
const pinned = computed(() => props.kind === 'layers' ? 1 : 0);

/**
 * Ordered entries (preset may be null if deleted), with the number of the
 * button each lands on (null = no button).
 */
const entries = computed(() => {
  const byId = new Map(engineStore.savedPresets.map(p => [p.id, p]));
  let position = pinned.value;
  return pickedIds.value.map((id) => {
    const preset = byId.get(id) ?? null;
    // No hiding in a picked list: every existing entry has a button.
    return { id, preset, position: preset ? ++position : null };
  });
});

const visibleEntries = computed(() => entries.value.filter(e => e.position !== null));
const summary = computed(() => arrangementSummary(
  pinned.value + visibleEntries.value.length,
  0,
  props.section.members.length,
));
/** Buttons an entry can be assigned to by right-click. */
const buttons = computed(() =>
  buttonChoices(visibleEntries.value.map(e => e.preset?.name ?? ''), pinned.value, props.section.members.length));

/**
 * Top-level presets and layer presets not yet in the list — candidates for
 * the add picker. Picked layers act as layer buttons.
 */
const addablePresets = computed(() => {
  const have = new Set(pickedIds.value);
  // Layers: the base layers of the section's kind (variants belong in a 'layer-variants' section).
  if (props.kind === 'layers') {
    return layerPresetsOfSlot(engineStore.savedPresets, props.section.layerSlot ?? DEFAULT_LAYER_SLOT)
      .filter(p => !have.has(p.id));
  }
  const presets = resolveSectionSource('all-presets', {
    savedPresets: engineStore.savedPresets,
    selectedPresetId: engineStore.selectedPresetId,
  }).map(s => s.preset);
  // Base layers only: variants are listed by the variants sources.
  const layers = engineStore.savedPresets.filter(p => !!p.layer && !p.basePresetId);
  return [...presets, ...layers].filter(p => !have.has(p.id));
});

/** Patch that stores `ids` as this list's picked ids. */
function idsPatch(ids: string[]): Pick<LiveSection, 'selectedPresetIds' | 'selectedLayerIds'> {
  return props.kind === 'layers' ? { selectedLayerIds: ids } : { selectedPresetIds: ids };
}

function setIds(ids: string[]) {
  emit('change', idsPatch(ids));
}

// ── Drag to reorder ──────────────────────────────────────────────────────────

const dragFromIdx = ref<number | null>(null);
const dragOverIdx = ref<number | null>(null);

function onDrop(toIdx: number) {
  const from = dragFromIdx.value;
  dragFromIdx.value = null;
  dragOverIdx.value = null;
  if (from === null || from === toIdx) return;
  const ids = [...pickedIds.value];
  const [moved] = ids.splice(from, 1);
  if (moved === undefined) return;
  ids.splice(toIdx, 0, moved);
  setIds(ids);
}

// ── Assign to button (right-click) ───────────────────────────────────────────

/** Puts an entry on the given button: it moves there; the others move along. */
function assignToButton(id: string, button: number) {
  // Entries without a button (deleted presets) are skipped when counting buttons.
  const noButton = new Set(entries.value.filter(e => e.position === null).map(e => e.id));
  emit('change', idsPatch(placeAtVisiblePosition(pickedIds.value, noButton, id, button - pinned.value)));
}

// ── Remove, add ──────────────────────────────────────────────────────────────

function remove(index: number) {
  const ids = [...pickedIds.value];
  ids.splice(index, 1);
  setIds(ids);
}

function add(id: string) {
  const ids = [...pickedIds.value];
  if (!id || ids.includes(id)) return;
  ids.push(id);
  setIds(ids);
}

function onAddChange(e: Event) {
  const select = e.target as HTMLSelectElement;
  add(select.value);
  select.value = '';
}
</script>

<template>
  <div class="flex flex-col gap-1.5">
    <LiveSectionListHeader :title="SECTION_SOURCE_LIST_TITLES[section.source]" :summary="summary" />
    <p v-if="kind === 'layers'" class="text-[10px] text-muted-foreground/70 leading-snug">
      Button 1 is "Preset": it takes the layer back to the active preset.
    </p>
    <div v-if="entries.length === 0" class="text-[10px] text-muted-foreground/70 leading-snug">
      {{ kind === 'layers' ? 'No layers picked. Add some below.' : 'No presets picked. Add some below.' }}
    </div>
    <div v-else class="flex flex-col gap-1">
      <LiveSectionAssignMenu
        v-for="(entry, i) in entries"
        :key="entry.id"
        :buttons="entry.preset ? buttons : []"
        :current="entry.position"
        @assign="(button) => assignToButton(entry.id, button)"
      >
        <div
          class="flex items-center gap-1 text-[11px] rounded"
          :class="dragOverIdx === i ? 'border-t-2 border-primary' : ''"
          :draggable="rename.renamingId.value !== entry.id"
          @dragstart="dragFromIdx = i"
          @dragover.prevent="dragOverIdx = i"
          @drop="onDrop(i)"
          @dragend="dragFromIdx = null; dragOverIdx = null"
        >
          <GripVertical class="size-3 shrink-0 text-muted-foreground/40 cursor-grab active:cursor-grabbing" />
          <span class="text-muted-foreground/60 w-4 tabular-nums shrink-0">{{ entry.position ?? '–' }}</span>
          <LiveSectionPresetName :preset="entry.preset" :rename="rename" />
          <button
            type="button"
            class="shrink-0 p-1 rounded text-muted-foreground hover:bg-destructive/20 hover:text-destructive"
            title="Remove from list"
            @click="remove(i)"
          >
            <Trash2 class="size-3" />
          </button>
        </div>
      </LiveSectionAssignMenu>
    </div>
    <select
      v-if="addablePresets.length > 0"
      class="w-full text-xs bg-background border border-border rounded px-2 py-1.5"
      :aria-label="kind === 'layers' ? 'Add layer' : 'Add preset'"
      @change="onAddChange"
    >
      <option value="">{{ kind === 'layers' ? '+ Add layer…' : '+ Add preset…' }}</option>
      <option v-for="p in addablePresets" :key="p.id" :value="p.id">{{ p.name ?? p.id }}</option>
    </select>
  </div>
</template>
