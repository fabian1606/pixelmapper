<script setup lang="ts">
/**
 * Leading mark of a layer (UX rule E6 / O3): the colour swatch of a values
 * layer's colour part (split for several steps), else the category icon of
 * its first part, or the layer icon (motion / texture). Shared by the layer entries,
 * linked slots of an expanded preset and the effect panel's change bar, so a
 * layer looks the same everywhere.
 *
 * Expects the resolved layer (`resolvedPresetMap` / `lists.presetById`): a
 * layer variant has no own `content`, only a patch over its base.
 */
import { computed } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import { layerSwatchBackground } from './layer-swatch';
import { getCategoryIcon } from './preset-rows';
import { LAYER_ICONS } from './layer-icons';

const props = defineProps<{
  /** The layer with its content resolved. */
  layer: Preset;
  /** Icon tint: primary while active, else muted. */
  active?: boolean;
}>();

/** CSS background of the colour swatch, or null. */
const swatch = computed(() => layerSwatchBackground(props.layer.content));

/** Icon when there is no swatch: category icon for values, else the layer icon. */
const icon = computed(() => {
  const l = props.layer;
  const first = l.content?.parts[0];
  if (l.layer === 'steps' && first) return getCategoryIcon(first.category);
  return LAYER_ICONS[l.layer ?? 'steps'];
});
</script>

<template>
  <span
    v-if="swatch"
    class="size-3 shrink-0 rounded-[3px] ring-1 ring-border/40"
    :style="{ background: swatch }"
    data-testid="layer-swatch"
  />
  <component :is="icon" v-else class="size-3 shrink-0" :class="active ? 'text-primary' : 'text-muted-foreground'" />
</template>
