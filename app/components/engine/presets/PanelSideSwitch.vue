<script setup lang="ts">
/**
 * Header of the saved section: the `Presets | Layers` switch (plan L8), drawn
 * like the effect panel's Values | Motion | Texture switch, with the count of
 * the shown side inside the active tab. A dot on `Layers` tells that a layer is
 * assigned while the Presets side is shown.
 */
import type { PanelSide } from './use-panel-side';

defineProps<{
  modelValue: PanelSide;
  /** Count of the shown side. */
  count: number;
  /** Any layer assigned (`engineStore.activeLayers` non-empty). */
  layersActive: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', side: PanelSide): void;
}>();

/** The two sides in order. */
const SIDES: { value: PanelSide; label: string }[] = [
  { value: 'presets', label: 'Presets' },
  { value: 'layers', label: 'Layers' },
];
</script>

<template>
  <!-- Same look as the Values | Motion | Texture switch of the effect panel (`CategoryEffectsManager.vue`). -->
  <div class="px-4 py-3 border-b border-border bg-sidebar">
    <div class="flex items-center justify-center p-1 bg-muted rounded-md border border-border" role="tablist" aria-label="Presets or layers">
      <button
        v-for="s in SIDES"
        :key="s.value"
        type="button"
        role="tab"
        class="flex-1 flex items-center justify-center gap-1 text-xs font-semibold py-1.5 rounded-sm transition-all duration-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        :class="modelValue === s.value ? 'bg-background text-foreground shadow-sm ring-1 ring-border' : 'text-muted-foreground hover:text-foreground'"
        :aria-selected="modelValue === s.value"
        :data-side="s.value"
        @click="emit('update:modelValue', s.value)"
      >
        {{ s.label }}
        <!-- Count of the shown side, like the element count on the effect panel tabs -->
        <span
          v-if="modelValue === s.value && count > 0"
          class="text-[10px] font-medium text-muted-foreground tabular-nums"
          data-side-count
        >{{ count }}</span>
        <span
          v-if="s.value === 'layers' && layersActive && modelValue === 'presets'"
          class="size-1.5 rounded-full bg-primary"
          title="A layer is active"
          data-testid="layers-dot"
        /><span v-if="s.value === 'layers' && layersActive && modelValue === 'presets'" class="sr-only">(a layer is active)</span>
      </button>
    </div>
  </div>
</template>
