<script setup lang="ts">
/**
 * One section of the Layers side (Values | Motion | Texture): a plain text
 * header with a chevron that folds the list (remembered per session), the
 * count and a save icon (saves the unsaved rows of this layer,
 * plan §4.2; rendered only while saving is possible, in the header's text
 * colour), then the base layers, listed like presets (accordion entries of
 * the Layers side's one accordion, variants nested inside). The kind's icon
 * is on each entry, not on the header. The count includes variants, as the
 * preset count does.
 */
import { computed, watch } from 'vue';
import { ChevronDown, Save } from 'lucide-vue-next';
import type { EffectLayer } from '~/utils/effects/types';
import type { Preset } from '~/utils/engine/preset-types';
import LayerEntry from './LayerEntry.vue';
import { LAYER_LABELS } from './layer-icons';
import { usePresetPanelContext } from './preset-panel-context';
import { useSectionCollapse } from './use-section-collapse';

const props = defineProps<{
  kind: EffectLayer;
  /** Hides the "no … layers yet" line (the Layers side shows its guide instead). */
  hideEmptyNote?: boolean;
}>();

const emit = defineEmits<{
  /** Layers created by the save icon (the panel starts the rename). */
  (e: 'created', presets: Preset[]): void;
}>();

const { lists, layerSave, layerJump, rename } = usePresetPanelContext();

/** Collapsed flags of the three sections (session-scoped). */
const collapsedSections = useSectionCollapse();

/** True while this section's list is folded away. */
const isCollapsed = computed(() => collapsedSections[props.kind]);

/** Chevron: folds / unfolds the list. */
function toggleCollapsed() {
  collapsedSections[props.kind] = !collapsedSections[props.kind];
}

/** Base layers of this kind. */
const layers = computed(() => lists.layerSections.value[props.kind]);

/** Layers of this kind, variants included (header count). */
const count = computed(() => lists.layerCounts.value[props.kind]);

/** Whether this kind can be saved right now (derived from the unsaved rows only). */
const addState = computed(() => layerSave.addState(props.kind));

/** Save: one layer per category in the unsaved rows of this kind. */
function onAdd() {
  if (!addState.value.enabled) return;
  const created = layerSave.saveLayer(props.kind);
  if (created.length > 0) emit('created', created);
}

/**
 * A folded section opens by itself when one of its layers needs to be seen:
 * it was just saved (its rename starts) or a preset row jumped to it.
 */
watch(() => [rename.renamingId.value, layerJump.highlightedId.value], (ids) => {
  if (!collapsedSections[props.kind]) return;
  const shows = (l: Preset) => ids.includes(l.id) || lists.getLayerVariants(l.id).some(v => ids.includes(v.id));
  if (layers.value.some(shows)) collapsedSections[props.kind] = false;
});
</script>

<template>
  <section :data-layer-section="kind">
    <!-- Section header: plain label, count, save icon (only while there is something to save); fixed height, so the icon causes no layout shift -->
    <div class="flex items-center gap-2 h-8 mt-1 pl-3 pr-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground" data-testid="layer-section-header">
      <!-- Chevron + label fold the section's list -->
      <button
        type="button"
        class="flex items-center gap-1.5 -ml-1.5 pl-0.5 pr-1 h-6 rounded-md uppercase tracking-wider transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        :aria-expanded="!isCollapsed"
        :title="isCollapsed ? `Show ${LAYER_LABELS[kind]} layers` : `Hide ${LAYER_LABELS[kind]} layers`"
        data-testid="layer-section-toggle"
        @click="toggleCollapsed"
      >
        <ChevronDown class="size-3 shrink-0 transition-transform" :class="{ '-rotate-90': isCollapsed }" />
        <span>{{ LAYER_LABELS[kind] }}</span>
      </button>
      <span class="font-medium tracking-normal tabular-nums" :class="{ 'text-foreground': count > 0 }">{{ count }}</span>
      <button
        v-if="addState.enabled"
        type="button"
        class="ml-auto flex items-center justify-center size-6 rounded-md transition-colors hover:text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        :title="`Save ${LAYER_LABELS[kind]} as a layer`"
        :aria-label="`Save ${LAYER_LABELS[kind]} as a layer`"
        data-testid="layer-add"
        @click="onAdd"
      >
        <Save class="size-3.5" />
      </button>
    </div>

    <!-- Collapsed: header only. Empty section: one muted line. -->
    <template v-if="isCollapsed" />
    <p v-else-if="layers.length === 0 && !hideEmptyNote" class="px-3 pb-1.5 text-[10px] text-muted-foreground opacity-60">
      No {{ LAYER_LABELS[kind].toLowerCase() }} layers yet.
    </p>

    <!-- Layers, listed like presets -->
    <div v-else-if="layers.length > 0" class="px-1.5 py-1.5 space-y-0.5">
      <LayerEntry v-for="layer in layers" :key="layer.id" :layer="layer" />
    </div>
  </section>
</template>
