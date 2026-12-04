<script setup lang="ts">
/**
 * Colour dot of a preset row: shows the manual colour or the one derived
 * from the preset; clicking opens the native colour picker (undoable).
 */
import { computed } from 'vue';
import type { Preset } from '~/utils/engine/preset-types';
import { getPresetMainColor } from '~/utils/engine/preset-color';
import { useEngineStore } from '~/stores/engine-store';
import { usePresetPanelContext } from './preset-panel-context';

const props = defineProps<{ preset: Preset }>();

const { actions } = usePresetPanelContext();
const engineStore = useEngineStore();

/** Displayed colour (manual override wins; layers / source rows resolved against the project's presets). */
const color = computed(() => getPresetMainColor(props.preset, engineStore.savedPresets));

/** Writes the picked colour. */
function onChange(e: Event) {
  actions.setPresetColor(props.preset, (e.target as HTMLInputElement).value);
}
</script>

<template>
  <label
    class="relative shrink-0 size-3 rounded-full ring-1 ring-border/40 cursor-pointer overflow-hidden"
    :style="{ backgroundColor: color }"
    :title="preset.color ? 'Klick: Farbe ändern' : 'Farbe aus Preset abgeleitet — Klick zum Überschreiben'"
    @click.stop
  >
    <input
      type="color"
      class="absolute inset-0 opacity-0 cursor-pointer"
      :value="color"
      @change="onChange"
    />
  </label>
</template>
