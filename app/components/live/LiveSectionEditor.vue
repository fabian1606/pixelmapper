<script setup lang="ts">
import { computed } from 'vue';
import { RefreshCw } from 'lucide-vue-next';
import { useLiveModeStore } from '~/stores/live-mode-store';
import { useEngineStore } from '~/stores/engine-store';
import { useHistory } from '~/components/engine/composables/use-history';
import {
  RemoveLiveSectionCommand,
  UpdateLiveSectionCommand,
} from '~/components/engine/commands/live-widget-commands';
import type { LiveSection, SectionSource, SectionTrigger } from '~/utils/live/types';
import { resolveSectionSource } from '~/utils/live/sections';
import { SECTION_TRIGGER_LABELS, sectionTrigger } from '~/utils/live/button-actions';
import { getPresetNaturalRGB, growColorVariants, type RGB } from '~/utils/live/color-utils';
import { DEFAULT_LAYER_SLOT, LAYER_KIND_LABELS } from '~/utils/live/layer-section';
import { isArrangeableSource } from '~/utils/live/section-arrangement';
import LiveLayerSlotPicker from './LiveLayerSlotPicker.vue';
import LiveSectionColorList from './LiveSectionColorList.vue';
import LiveSectionPickedList from './LiveSectionPickedList.vue';
import LiveSectionPresetList from './LiveSectionPresetList.vue';

/**
 * Editor for one live section, in two parts. On top the settings as one
 * label / value grid: name, what fills the buttons (source + its
 * parameters), the trigger and the buttons (member assignment mode). Below, the content:
 * the list of what lands on which button (presets, layers or colors), which
 * is where reordering, hiding and renaming happen; then the host's
 * appearance controls (slot) and the remove actions. While buttons are
 * being assigned only the "Done" banner shows. Used both when a whole
 * section is selected and inline under a button whose action is "Section".
 */
const props = defineProps<{
  section: LiveSection;
}>();

const store = useLiveModeStore();
const engineStore = useEngineStore();
const history = useHistory();

/** Applies a patch to the edited section through the history. */
function updateSection(patch: Partial<Omit<LiveSection, 'id' | 'members'>>) {
  if (!store.activePageId) return;
  history.execute(new UpdateLiveSectionCommand(store.activePageId, props.section.id, patch));
}

function updateSectionName(name: string) {
  updateSection({ name });
}

function updateSectionTrigger(trigger: SectionTrigger) {
  updateSection({ trigger });
}

const trigger = computed(() => sectionTrigger(props.section));
const TRIGGER_HINTS: Record<SectionTrigger, string> = {
  press: 'The pressed button becomes active.',
  hold: 'Plays while held, then goes back to the preset from before.',
  toggle: 'Press to activate. Press the lit button again to go back to the preset from before.',
};

/** Natural RGB of the active preset — the base for color-variant palettes. */
function activePresetRGB(): RGB | null {
  return engineStore.selectedPresetId
    ? getPresetNaturalRGB(engineStore.selectedPresetId, engineStore.savedPresets, engineStore.flatFixtures)
    : null;
}

/** Ids the section's automatic list shows right now, in the section's own order (hidden ones included). */
function listedIds(source: 'all-presets' | 'layers'): string[] {
  return resolveSectionSource(source, {
    savedPresets: engineStore.savedPresets,
    selectedPresetId: engineStore.selectedPresetId,
    layerSlot: props.section.layerSlot,
    presetOrder: props.section.presetOrder,
  }).filter(s => !s.clearsLayerSlot).map(s => s.preset.id);
}

function updateSectionSource(source: SectionSource) {
  const sec = props.section;
  const patch: Partial<Omit<LiveSection, 'id' | 'members'>> = { source };
  // Seed a stable color palette so it doesn't shift on every recount.
  if (source === 'color-variants') {
    patch.colorVariants = growColorVariants(sec.colorVariants, sec.members.length, activePresetRGB());
  }
  // Seed the curated list from the current "all" list on first switch,
  // so the user starts from everything and prunes/reorders from there.
  if (source === 'selected-presets' && (!sec.selectedPresetIds || sec.selectedPresetIds.length === 0)) {
    patch.selectedPresetIds = listedIds('all-presets');
  }
  // A layers section starts on the default kind; the user picks another below.
  if ((source === 'layers' || source === 'layer-variants') && !sec.layerSlot) patch.layerSlot = { ...DEFAULT_LAYER_SLOT };
  updateSection(patch);
}

// ── What fills the buttons: source choice + All / Choose ─────────────────────

/**
 * Choices of "Fill with". Presets and layers each are one choice; whether
 * all of them or only picked ones are listed is the All / Choose switch
 * above the list ('all-presets' vs 'selected-presets', `pick` for layers).
 */
type SourceChoice = Exclude<SectionSource, 'selected-presets'>;
const SOURCE_OPTIONS: Record<SourceChoice, string> = {
  'all-presets': 'Presets',
  'preset-variants': 'Variants of the active preset',
  'color-variants': 'Colors of the active preset',
  layers: 'Layers',
  'layer-variants': 'Variants of the active layer',
};
/** The "Fill with" choice the section's source belongs to. */
const sourceChoice = computed<SourceChoice>(() =>
  props.section.source === 'selected-presets' ? 'all-presets' : props.section.source);

/** 'all' / 'choose' for sources that have the switch, null for the others. */
const pickMode = computed<'all' | 'choose' | null>(() => {
  switch (props.section.source) {
    case 'all-presets': return 'all';
    case 'selected-presets': return 'choose';
    case 'layers': return props.section.pick === 'choose' ? 'choose' : 'all';
    default: return null;
  }
});
const PICK_OPTIONS = [
  { value: 'all', label: 'All', title: 'Every one, new ones are added automatically' },
  { value: 'choose', label: 'Choose', title: 'Only the ones you pick' },
] as const;

/** Switches between listing everything and a picked list (seeded from what is listed now). */
function setPickMode(mode: 'all' | 'choose') {
  if (mode === pickMode.value) return;
  const sec = props.section;
  if (sec.source === 'layers') {
    const patch: Partial<Omit<LiveSection, 'id' | 'members'>> = { pick: mode };
    if (mode === 'choose' && !sec.selectedLayerIds?.length) patch.selectedLayerIds = listedIds('layers');
    updateSection(patch);
    return;
  }
  updateSectionSource(mode === 'choose' ? 'selected-presets' : 'all-presets');
}

/** Sources whose buttons change whenever another preset becomes active. */
const isDynamic = computed(() => props.section.source === 'preset-variants' || props.section.source === 'color-variants');
/** Buttons change whenever another layer of the section's kind becomes active. */
const followsLayer = computed(() => props.section.source === 'layer-variants');

// ── Member assignment (mapping mode) ─────────────────────────────────────────

function enterSectionMappingMode() {
  store.sectionMappingMode = props.section.id;
  store.isolatedSectionId = null;
  store.isolatedGroupId = null;
  // While mapping, we surface the section directly — no individual widget
  // should appear "selected" with a blue ring on the canvas.
  store.selectedWidgetIds = new Set();
  store.selectedControlId = null;
  store.selectedSectionId = props.section.id;
}

const isInMappingMode = computed(() => store.sectionMappingMode === props.section.id);

function deleteSection() {
  if (!store.activePageId) return;
  history.execute(new RemoveLiveSectionCommand(store.activePageId, props.section.id));
}

/**
 * Why the buttons of a dynamic source change. The layer kind itself is
 * fixed by the section, so it is named: only the active layer of that kind matters.
 */
const dynamicHint = computed(() => {
  if (!followsLayer.value) return 'buttons change when another preset becomes active';
  const kind = LAYER_KIND_LABELS[(props.section.layerSlot ?? DEFAULT_LAYER_SLOT).layer].toLowerCase();
  return `buttons change when another ${kind} layer becomes active`;
});

/** Whether the source takes a layer kind / category (shown as its own grid row). */
const hasLayerSlot = computed(() => props.section.source === 'layers' || props.section.source === 'layer-variants');
</script>

<template>
  <div class="flex flex-col gap-3">
    <!-- Mapping mode banner -->
    <div
      v-if="isInMappingMode"
      class="flex items-center justify-between gap-2 px-2 py-1.5 rounded bg-violet-500/20 ring-1 ring-violet-400/50"
    >
      <span class="text-[10px] text-violet-300 leading-snug">
        {{ section.members.length }} {{ section.members.length === 1 ? 'button' : 'buttons' }} · click a button to add or remove it
      </span>
      <button
        type="button"
        class="shrink-0 px-2 py-1 rounded text-[11px] font-medium bg-violet-500 hover:bg-violet-400 text-white transition-colors"
        @click="store.exitSectionMappingMode()"
      >
        Done
      </button>
    </div>

    <!-- While assigning buttons only the banner shows: the rest is not what the user is doing. -->
    <template v-if="!isInMappingMode">
    <!-- ── Settings: one label / value grid ─────────────────────────────── -->
    <div class="grid grid-cols-[3.25rem_minmax(0,1fr)] gap-x-2 gap-y-1.5 items-center">
      <label :for="`section-name-${section.id}`" class="text-[10px] text-muted-foreground">Name</label>
      <input
        :id="`section-name-${section.id}`"
        type="text"
        class="min-w-0 text-xs bg-background border border-border rounded px-2 py-1.5"
        placeholder="Section name"
        :value="section.name ?? ''"
        @change="(e) => updateSectionName((e.target as HTMLInputElement).value)"
      />

      <label :for="`section-source-${section.id}`" class="text-[10px] text-muted-foreground">Fill with</label>
      <select
        :id="`section-source-${section.id}`"
        class="min-w-0 text-xs bg-background border border-border rounded px-2 py-1.5"
        :value="sourceChoice"
        @change="(e) => updateSectionSource((e.target as HTMLSelectElement).value as SectionSource)"
      >
        <option v-for="(label, key) in SOURCE_OPTIONS" :key="key" :value="key">{{ label }}</option>
      </select>

      <!-- Property of the source, said right under it (before its parameters) -->
      <span
        v-if="isDynamic || followsLayer"
        class="col-start-2 flex items-center gap-1 text-[10px] text-violet-300"
      >
        <RefreshCw class="size-3 shrink-0" />
        {{ dynamicHint }}
      </span>

      <!-- Parameters of the source: which kind of layer it looks at -->
      <template v-if="hasLayerSlot">
        <span class="text-[10px] text-muted-foreground">Of kind</span>
        <LiveLayerSlotPicker
          :slot-value="section.layerSlot ?? DEFAULT_LAYER_SLOT"
          @change="(layerSlot) => updateSection({ layerSlot })"
        />
      </template>

      <label :for="`section-trigger-${section.id}`" class="text-[10px] text-muted-foreground">Trigger</label>
      <select
        :id="`section-trigger-${section.id}`"
        class="min-w-0 text-xs bg-background border border-border rounded px-2 py-1.5"
        :value="trigger"
        @change="(e) => updateSectionTrigger((e.target as HTMLSelectElement).value as SectionTrigger)"
      >
        <option v-for="(label, key) in SECTION_TRIGGER_LABELS" :key="key" :value="key">{{ label }}</option>
      </select>
      <p class="col-start-2 text-[10px] text-muted-foreground/70 leading-snug">{{ TRIGGER_HINTS[trigger] }}</p>

      <!-- Buttons last: count + the Assign button (it may stand out here, at the end of the grid) -->
      <span class="text-[10px] text-muted-foreground">Buttons</span>
      <div class="flex items-center gap-1.5 min-w-0">
        <span class="flex-1 min-w-0 truncate text-xs">{{ section.members.length }} assigned</span>
        <button
          type="button"
          class="shrink-0 px-2 py-1 rounded text-[11px] font-medium transition-colors whitespace-nowrap bg-accent hover:bg-accent/80"
          title="Assign buttons to this section"
          @click="enterSectionMappingMode"
        >
          Assign
        </button>
      </div>
    </div>

    <!-- ── Content: what lands on which button ──────────────────────────── -->
    <div class="flex flex-col gap-2 pt-3 border-t border-border">
      <!-- All / Choose: list every preset / layer, or only picked ones -->
      <div v-if="pickMode" class="grid grid-cols-2 rounded border border-border overflow-hidden" role="radiogroup" aria-label="Which ones">
        <button
          v-for="opt in PICK_OPTIONS"
          :key="opt.value"
          type="button"
          role="radio"
          :aria-checked="pickMode === opt.value"
          class="px-2 py-1 text-[11px] transition-colors"
          :class="pickMode === opt.value ? 'bg-accent font-medium' : 'text-muted-foreground hover:bg-accent/40'"
          :title="opt.title"
          @click="setPickMode(opt.value)"
        >
          {{ opt.label }}
        </button>
      </div>
      <!-- Curated list: reorder, hide, remove, add -->
      <LiveSectionPickedList
        v-if="pickMode === 'choose'"
        :section="section"
        :kind="section.source === 'layers' ? 'layers' : 'presets'"
        @change="updateSection"
      />
      <!-- Automatic lists: reorder by drag, hide with the eye -->
      <LiveSectionPresetList
        v-else-if="isArrangeableSource(section.source)"
        :section="section"
        @change="updateSection"
      />
      <!-- Color variants: recolor, reorder by drag, hide with the eye -->
      <LiveSectionColorList
        v-else-if="section.source === 'color-variants'"
        :section="section"
        @change="updateSection"
      />
    </div>

    <!-- ── Appearance supplied by the host (shared look of the section's buttons) ── -->
    <div v-if="$slots.appearance" class="flex flex-col gap-2 pt-3 border-t border-border">
      <span class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Appearance</span>
      <slot name="appearance" />
    </div>

    <!-- ── Remove: host actions (e.g. "Remove from section") and delete ─── -->
    <div class="flex items-center gap-3 pt-3 border-t border-border">
      <slot name="actions" />
      <button
        type="button"
        class="ml-auto text-[11px] text-destructive/80 hover:text-destructive underline-offset-2 hover:underline"
        @click="deleteSection"
      >
        Delete section
      </button>
    </div>
    </template>
  </div>
</template>
