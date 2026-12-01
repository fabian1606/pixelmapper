<script setup lang="ts">
/**
 * Steps tab (approved UX 1A·S): TIMING (Step Length | Fade Length, then
 * offset | playback; only once there are two steps, like today), then the
 * step chips with color swatches. The step's values (color wheel, faders)
 * follow below in the properties sidebar as today; while the edited step is
 * a gradient, the GRADIENT group replaces them (approved S-B: stop bar +
 * color input for the selected stop, "Make solid") and its chip shows the
 * blend. Steps live on the channels' chasers (plan §2.1); every action here
 * is one undo step via the chaser history.
 */
import { computed } from 'vue';
import { useActiveEffect } from '~/composables/effects/use-active-effect';
import { useEngineStore } from '~/stores/engine-store';
import { getStepGradient, gradientCss } from '~/utils/effects/gradient';
import type { ChannelChaserConfig, SpeedConfig } from '~/utils/engine/types';
import type { ChannelCategoryKey } from '~/utils/engine/channel-categories';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { Playback } from '~/utils/effects/types';
import LayerTimingRow from './LayerTimingRow.vue';
import ElementChips from './ElementChips.vue';
import type { ElementChip } from './ElementChips.vue';
import PanelGroup from './PanelGroup.vue';
import GradientGroup from './GradientGroup.vue';
import { stepSwatches } from './step-swatches';

const props = defineProps<{
  chaser: ChannelChaserConfig;
  fixtures: Fixture[];
  category: ChannelCategoryKey;
}>();

const emit = defineEmits<{
  'update-timing': [key: 'stepDuration' | 'fadeDuration', value: SpeedConfig];
  'set-playback': [Playback];
  'set-active-step': [index: number];
  'add-step': [];
  'delete-active-step': [];
  'dropdown-open-change': [boolean];
}>();

const active = useActiveEffect();
const engineStore = useEngineStore();

/** One chip per step (ids = indices, like the editor store); gradient steps show their blend. */
const chips = computed<ElementChip[]>(() => {
  // Swatches read the plain chaser configs: re-read on every channel value change.
  void engineStore.channelValuesTick;
  const swatches = stepSwatches(props.fixtures, props.category, props.chaser.stepsCount);
  // Step gradients live on the steps layer's effect.
  const effect = active.stepsEffect.value;
  return swatches.map((swatch, i) => {
    const gradient = effect ? getStepGradient(effect, i) : undefined;
    return { id: String(i), swatch: gradient ? gradientCss(gradient) : swatch, title: `Step ${i + 1}` };
  });
});
</script>

<template>
  <div class="flex flex-col gap-3" data-steps-tab>
    <PanelGroup v-if="chaser.stepsCount > 1" title="Timing">
      <LayerTimingRow
        :length="chaser.stepDuration"
        :fade="chaser.fadeDuration"
        :playback="chaser.playback ?? 'loop'"
        @update:length="v => emit('update-timing', 'stepDuration', v)"
        @update:fade="v => emit('update-timing', 'fadeDuration', v)"
        @update:playback="v => emit('set-playback', v)"
        @dropdown-open-change="v => emit('dropdown-open-change', v)"
      />
    </PanelGroup>
    <PanelGroup title="Steps">
      <ElementChips
        :chips="chips"
        :selected-id="String(chaser.activeEditStep)"
        :can-delete="chaser.stepsCount > 1"
        add-title="Add Step"
        delete-title="Delete Step"
        @select="id => emit('set-active-step', Number(id))"
        @add="emit('add-step')"
        @delete="emit('delete-active-step')"
      />
    </PanelGroup>
    <GradientGroup :step-index="chaser.activeEditStep" />
  </div>
</template>
