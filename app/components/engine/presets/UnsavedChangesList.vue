<script setup lang="ts">
/**
 * "Unsaved changes" (the programmer), above both sides of the panel: one
 * row per changed category / effect with the category icon, the label and
 * the layer icon. Clicking a row selects its fixtures and opens the tab.
 */
import type { PresetCategory } from '~/utils/engine/preset-types';
import { isEffectCategory } from '~/components/engine/composables/preset-effects';
import { getCategoryIcon, layerOfRow } from './preset-rows';
import { LAYER_ICONS, LAYER_LABELS } from './layer-icons';

defineProps<{ rows: readonly PresetCategory[] }>();

const emit = defineEmits<{
  (e: 'rowClick', row: PresetCategory): void;
}>();
</script>

<template>
  <div class="h-40 overflow-y-auto pb-5">
    <div v-if="rows.length === 0" class="px-3 py-3 text-[10px] text-muted-foreground opacity-50">
      No changes in programmer
    </div>
    <div v-else class="py-1 px-1.5 space-y-0.5">
      <button
        v-for="(row, idx) in rows"
        :key="idx"
        type="button"
        class="flex items-center gap-2 w-full px-2 py-1.5 rounded-sm text-xs hover:bg-accent/60 transition-colors group/ucat text-left"
        data-testid="unsaved-row"
        @click="emit('rowClick', row)"
      >
        <component
          :is="getCategoryIcon(row.type)"
          class="size-3.5 shrink-0 transition-colors"
          :class="isEffectCategory(row) ? 'text-modifier' : 'text-foreground'"
        />
        <span
          class="flex-1 truncate transition-colors"
          :class="isEffectCategory(row) ? 'text-modifier font-medium' : 'text-foreground'"
        >
          {{ row.label }}
        </span>
        <span
          class="opacity-0 group-hover/ucat:opacity-70 transition-opacity text-[10px] shrink-0"
          :class="isEffectCategory(row) ? 'text-modifier' : 'text-foreground'"
        >
          {{ LAYER_LABELS[layerOfRow(row)] }}
        </span>
        <component
          :is="LAYER_ICONS[layerOfRow(row)]"
          class="size-3 shrink-0 opacity-60"
          :class="isEffectCategory(row) ? 'text-modifier' : 'text-muted-foreground'"
          :aria-label="LAYER_LABELS[layerOfRow(row)]"
        />
      </button>
    </div>
  </div>
</template>
