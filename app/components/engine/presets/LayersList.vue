<script setup lang="ts">
/**
 * Layers side of the panel (plan §5): one section per layer kind, inside one
 * single-open accordion like the Presets side (one entry open at a time,
 * `openLayer`). Without any layer, a short guide in the look of the "No
 * Presets" empty state explains what a layer is and how to make one; it
 * sits below the sections, because their save icon is how. After saving
 * the first new layer goes into inline rename, as "Create Preset" does.
 */
import { nextTick } from 'vue';
import { Layers } from 'lucide-vue-next';
import type { Preset } from '~/utils/engine/preset-types';
import { Accordion } from '@/components/ui/accordion';
import LayerSection from './LayerSection.vue';
import { LAYER_ORDER } from './layer-icons';
import { usePresetPanelContext } from './preset-panel-context';

const { rename, lists, openLayer } = usePresetPanelContext();
const { layerCount } = lists;

/** Starts renaming the first created layer once it is rendered. */
function onCreated(presets: Preset[]) {
  const first = presets[0];
  if (first) nextTick(() => rename.startRename(first));
}
</script>

<template>
  <div class="py-1">
    <Accordion v-model="openLayer" type="single" collapsible>
      <LayerSection
        v-for="kind in LAYER_ORDER"
        :key="kind"
        :kind="kind"
        :hide-empty-note="layerCount === 0"
        @created="onCreated"
      />
    </Accordion>

    <!-- Guide while there is no layer at all (same look as "No Presets"), below the sections -->
    <div v-if="layerCount === 0" class="flex flex-col items-start p-6 gap-3 text-muted-foreground opacity-60" data-testid="layers-empty">
      <Layers class="size-6 self-center mx-auto" />
      <span class="text-sm font-semibold text-foreground w-full text-center">No Layers</span>
      <p class="text-xs text-center">
        A layer stores only the values, only the motion or only the texture of one category, without the fixtures.
        Program something or play a preset, then press the save icon next to Values, Motion or Texture above.
      </p>
    </div>
  </div>
</template>
