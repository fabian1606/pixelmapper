<script setup lang="ts">
/**
 * GRADIENT group of a gradient step (approved UX S-B): replaces the step's
 * color controls while the edited step is a gradient. "Make solid" in the
 * heading (keeps the selected stop's color), the stop bar (shared selection
 * with the canvas), then the color input for the selected stop and faders
 * for its other channel types (white, amber, dimmer, …).
 */
import { computed, toRef } from 'vue';
import Replaceable from '~/components/extension-host/Replaceable.vue';
import type { RgbColor } from '@pixelmapper/extension-api';
import PanelGroup from './PanelGroup.vue';
import GradientStopBar from './GradientStopBar.vue';
import { PANEL_FADER_FILL } from './element-kinds';
import { hasRgb, rgbPatch, stopFaderTypes, stopRgb, typeLabel } from './gradient-panel';
import { useStepGradient } from './use-step-gradient';

const props = defineProps<{ stepIndex: number }>();

const g = useStepGradient(toRef(props, 'stepIndex'));
const { gradient, stopIndex } = g;

/** Values of the selected stop. */
const values = computed(() => gradient.value?.stops[stopIndex.value]?.values ?? {});
</script>

<template>
  <PanelGroup v-if="gradient" title="Gradient" data-gradient-group>
    <template #action>
      <button
        type="button"
        class="rounded-[5px] border border-border px-1.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted"
        data-make-solid
        @click="g.makeStepSolid()"
      >
        Make solid
      </button>
    </template>

    <GradientStopBar
      :gradient="gradient"
      :selected="stopIndex"
      @select="g.selectStop"
      @add="g.addStop"
      @move-preview="g.previewMove"
      @move-commit="g.commitMove"
      @move-cancel="g.cancelMove"
      @delete="g.deleteStop"
    />

    <Replaceable
      v-if="hasRgb(values)"
      name="pm.colorInput"
      :model-value="stopRgb(values)"
      @update:model-value="(c: RgbColor) => g.setValues(rgbPatch(c))"
      @scrub-start="g.scrub.start()"
      @scrub-end="g.scrub.end()"
    />
    <Replaceable
      v-for="t in stopFaderTypes(values)"
      :key="t"
      name="pm.fader"
      :color="PANEL_FADER_FILL"
      :label="typeLabel(t)"
      unit="%"
      :min="0"
      :max="1"
      :model-value="(values[t] ?? 0) / 255"
      @scrub-start="g.scrub.start()"
      @update:model-value="(v: number) => g.setValues({ [t]: Math.round(v * 255) })"
      @scrub-end="g.scrub.end()"
    />
    <p class="text-[11px] text-muted-foreground leading-snug">
      Edits the selected stop. Click the bar to add a stop, Backspace removes it.
    </p>
  </PanelGroup>
</template>
