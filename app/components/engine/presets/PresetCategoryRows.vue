<script setup lang="ts">
/**
 * Rows of an expanded preset or variant, one `PresetSlotRow` each: inline
 * rows as before, rows linked to a layer (`source`) with the layer's mark,
 * name and a link icon. Every row of a layer slot has the slot menu.
 */
import type { Preset, PresetCategory } from '~/utils/engine/preset-types';
import PresetSlotRow from './PresetSlotRow.vue';

defineProps<{
  preset: Preset;
  rows: PresetCategory[];
  /** Variant rows: no fixture count, hover shows the layer only. */
  compact?: boolean;
}>();
</script>

<template>
  <PresetSlotRow
    v-for="(row, idx) in rows"
    :key="idx"
    :preset="preset"
    :row="row"
    :compact="compact"
  />
</template>
