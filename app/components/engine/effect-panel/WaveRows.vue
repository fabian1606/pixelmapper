<script setup lang="ts">
/**
 * Rows of the WAVE group (stored kind `strobe`): Shape (Hard · Soft · Pump),
 * Rate (beats, or Hz in time mode), Flash (Hard only), Offset (None · Random
 * · Alternate · Direction) and its Amount (`scatter`, Random only). The
 * Direction arrow is edited on the canvas. Faders emit start / value / end
 * (preview while dragged, one undo step on release); selects emit one change.
 */
import { computed } from 'vue';
import Replaceable from '~/components/extension-host/Replaceable.vue';
import { waveOffsetOf, waveShapeOf } from '~/utils/effects/texture-features';
import type { Texture, WaveOffset, WaveShape } from '~/utils/effects/types';
import type { SpeedConfig } from '~/utils/engine/types';
import PanelSelectRow from './PanelSelectRow.vue';
import { PANEL_FADER_FILL } from './element-kinds';
import { WAVE_OFFSET_OPTIONS, WAVE_SHAPE_OPTIONS, showsWaveAmount, showsWaveFlash } from './texture-feature-options';
import { paramValue, strobeRate, strobeRateLabel, strobeRateOptions, strobeRateUnit } from './texture-options';

const props = defineProps<{
  texture: Texture;
  /** Unit of the texture layer (rate in beats or Hz). */
  mode: SpeedConfig['mode'];
}>();

const emit = defineEmits<{
  'set-shape': [WaveShape];
  'set-rate': [number];
  'set-offset': [WaveOffset];
  'fader-start': [];
  fader: [key: string, value: number];
  'fader-end': [];
  'dropdown-open-change': [boolean];
}>();

/** Rate options as strings (select values). */
const rateOptions = computed(() => strobeRateOptions(props.mode).map(o => ({ value: String(o.value), label: o.label })));
const rate = computed(() => strobeRate(props.texture, props.mode));

/** The faders of the group: Flash (Hard) after Rate, Amount (Random) after Offset. */
const flashFader = computed(() => showsWaveFlash(props.texture));
const amountFader = computed(() => showsWaveAmount(props.texture));
</script>

<template>
  <PanelSelectRow
    label="Shape"
    :model-value="waveShapeOf(texture)"
    :options="WAVE_SHAPE_OPTIONS"
    @update="v => emit('set-shape', v as WaveShape)"
    @dropdown-open-change="v => emit('dropdown-open-change', v)"
  />
  <PanelSelectRow
    label="Rate"
    :model-value="String(rate)"
    :options="rateOptions"
    :unit="strobeRateUnit(mode)"
    :fallback-label="strobeRateLabel(rate, mode)"
    @update="v => emit('set-rate', Number(v))"
    @dropdown-open-change="v => emit('dropdown-open-change', v)"
  />
  <Replaceable
    v-if="flashFader"
    name="pm.fader"
    data-wave-flash
    :color="PANEL_FADER_FILL"
    label="Flash"
    unit="%"
    :min="0"
    :max="1"
    :model-value="paramValue(texture, 'flash')"
    @scrub-start="emit('fader-start')"
    @update:model-value="(v: number) => emit('fader', 'flash', v)"
    @scrub-end="emit('fader-end')"
  />
  <PanelSelectRow
    label="Offset"
    :model-value="waveOffsetOf(texture)"
    :options="WAVE_OFFSET_OPTIONS"
    @update="v => emit('set-offset', v as WaveOffset)"
    @dropdown-open-change="v => emit('dropdown-open-change', v)"
  />
  <Replaceable
    v-if="amountFader"
    name="pm.fader"
    data-wave-amount
    :color="PANEL_FADER_FILL"
    label="Amount"
    unit="%"
    :min="0"
    :max="1"
    :model-value="paramValue(texture, 'scatter')"
    @scrub-start="emit('fader-start')"
    @update:model-value="(v: number) => emit('fader', 'scatter', v)"
    @scrub-end="emit('fader-end')"
  />
</template>
