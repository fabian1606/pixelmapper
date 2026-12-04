<script setup lang="ts">
/**
 * What an expanded layer (or variant) contains: one row per part
 * (category), in the look of an expanded preset's category rows
 * (`PresetSlotRow`): the category icon (for every kind, values included),
 * then the category name (`layer-content-rows.ts`).
 *
 * A click shows the part: the layer is applied if needed, its fixtures are
 * selected and the properties panel opens on the part's category with its
 * first element selected, so the canvas shows its handles
 * (`onLayerContentClick`). Only mounted while the entry is expanded, so the
 * rows are computed for that entry only.
 */
import { computed } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import { layerContentRows } from './layer-content-rows';
import { usePresetPanelContext } from './preset-panel-context';

const props = defineProps<{
  /** The layer or variant with its content resolved. */
  layer: Preset;
}>();

const { onLayerContentClick } = usePresetPanelContext();

/** One row per part of the layer's content. */
const rows = computed(() => layerContentRows(props.layer.content));

/** Effect parts are tinted like effect rows of a preset. */
const isEffect = computed(() => props.layer.layer !== 'steps');
</script>

<template>
  <div>
    <button
      v-for="row in rows"
      :key="row.key"
      type="button"
      class="flex items-center gap-2 w-full rounded-sm px-2 py-1.5 text-xs text-left hover:bg-accent/60 transition-colors group/cat"
      :title="`Show ${row.label} on the canvas`"
      data-testid="layer-content-row"
      @click="onLayerContentClick(layer, row)"
    >
      <component
        :is="row.icon"
        class="size-3.5 shrink-0 transition-colors"
        :class="isEffect ? 'text-modifier' : 'text-muted-foreground group-hover/cat:text-foreground'"
      />
      <span
        class="truncate transition-colors"
        :class="isEffect ? 'text-modifier font-medium' : 'text-muted-foreground group-hover/cat:text-foreground'"
      >{{ row.label }}</span>
    </button>
    <p v-if="rows.length === 0" class="px-2 py-1.5 text-[10px] text-muted-foreground opacity-60">Empty</p>
  </div>
</template>
