<script setup lang="ts">
import { computed } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import type { EffectLayer } from '~/utils/effects/types';
import type { PresetCategoryType } from '~/utils/engine/preset-types';
import { ALL_CATEGORIES_LABEL, LAYER_CATEGORY_LABELS, LAYER_KIND_LABELS, layerPresetsOfSlot } from '~/utils/live/layer-section';
import type { LayerSectionSlot } from '~/utils/live/types';

/**
 * Slot picker of a 'layers' / 'layer-variants' section: layer kind (Values / Motion / Texture)
 * × category, with "All" (the default) for every layer of the kind. The
 * section lists "Preset" plus every layer of that slot. Only the two
 * selects: the section editor's settings grid supplies the label, the
 * content list explains what the buttons show.
 */
const props = defineProps<{
  /** Current slot of the section. */
  slotValue: LayerSectionSlot;
}>();

const emit = defineEmits<{
  (e: 'change', slot: LayerSectionSlot): void;
}>();

const engineStore = useEngineStore();

/** Number of layer presets the chosen slot lists (shown as a hint). */
const layerCount = computed(() => layerPresetsOfSlot(engineStore.savedPresets, props.slotValue).length);

/** Emits the slot with one part changed. */
function setPart(patch: Partial<LayerSectionSlot>) {
  emit('change', { ...props.slotValue, ...patch });
}
</script>

<template>
  <div class="flex gap-1.5 min-w-0" :title="`${layerCount} ${layerCount === 1 ? 'layer' : 'layers'} of this kind`">
    <select
      class="flex-1 min-w-0 text-xs bg-background border border-border rounded px-2 py-1.5"
      aria-label="Layer kind"
      :value="slotValue.layer"
      @change="(e) => setPart({ layer: (e.target as HTMLSelectElement).value as EffectLayer })"
    >
      <option v-for="(label, key) in LAYER_KIND_LABELS" :key="key" :value="key">{{ label }}</option>
    </select>
    <select
      class="flex-1 min-w-0 text-xs bg-background border border-border rounded px-2 py-1.5"
      aria-label="Category"
      :value="slotValue.category"
      @change="(e) => setPart({ category: (e.target as HTMLSelectElement).value as PresetCategoryType | 'all' })"
    >
      <option value="all">{{ ALL_CATEGORIES_LABEL }}</option>
      <option v-for="(label, key) in LAYER_CATEGORY_LABELS" :key="key" :value="key">{{ label }}</option>
    </select>
  </div>
</template>
