<script setup lang="ts">
/**
 * Presets side of the panel: base presets (no `layer`) as a single-open
 * accordion, variants nested inside. Empty state when there are none.
 */
import { Save } from 'lucide-vue-next';
import { Accordion } from '@/components/ui/accordion';
import PresetListItem from './PresetListItem.vue';
import { usePresetPanelContext } from './preset-panel-context';

const { lists, openPreset } = usePresetPanelContext();
const { basePresets } = lists;
</script>

<template>
  <div v-if="basePresets.length === 0" class="flex flex-col items-start p-6 gap-3 text-muted-foreground opacity-60">
    <Save class="size-6 self-center mx-auto" />
    <span class="text-sm font-semibold text-foreground w-full text-center">No Presets</span>
    <p class="text-xs text-center">Presets allow you to save and recall channel values and effects across multiple fixtures.</p>
  </div>

  <Accordion v-else v-model="openPreset" type="single" collapsible class="px-1.5 py-1.5 space-y-0.5">
    <PresetListItem v-for="preset in basePresets" :key="preset.id" :preset="preset" />
  </Accordion>
</template>
