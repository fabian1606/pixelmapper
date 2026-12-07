<script setup lang="ts">
/**
 * Rows of the SPARKLE group: Mode (Flash · Dropout), then the Density and
 * Decay faders. Faders emit start / value / end (preview while dragged, one
 * undo step on release); the select emits one change.
 */
import Replaceable from '~/components/extension-host/Replaceable.vue';
import { sparkleModeOf } from '~/utils/effects/texture-features';
import type { SparkleMode, Texture } from '~/utils/effects/types';
import PanelSelectRow from './PanelSelectRow.vue';
import { PANEL_FADER_FILL } from './element-kinds';
import { SPARKLE_MODE_OPTIONS } from './texture-feature-options';
import { TEXTURE_FADERS, paramValue } from './texture-options';

defineProps<{ texture: Texture }>();

const emit = defineEmits<{
  'set-mode': [SparkleMode];
  'fader-start': [];
  fader: [key: string, value: number];
  'fader-end': [];
  'dropdown-open-change': [boolean];
}>();
</script>

<template>
  <PanelSelectRow
    label="Mode"
    :model-value="sparkleModeOf(texture)"
    :options="SPARKLE_MODE_OPTIONS"
    @update="v => emit('set-mode', v as SparkleMode)"
    @dropdown-open-change="v => emit('dropdown-open-change', v)"
  />
  <Replaceable
    v-for="f in TEXTURE_FADERS.sparkle.main"
    :key="f.key"
    name="pm.fader"
    :color="PANEL_FADER_FILL"
    :label="f.label"
    unit="%"
    :min="0"
    :max="1"
    :model-value="paramValue(texture, f.key)"
    @scrub-start="emit('fader-start')"
    @update:model-value="(v: number) => emit('fader', f.key, v)"
    @scrub-end="emit('fader-end')"
  />
</template>
