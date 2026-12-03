<script setup lang="ts">
/**
 * Timing of one layer (approved UX 1A): a 2×2 grid.
 * Row 1: mode toggle + length combobox (`SpeedControl`); in the Steps
 * variant Step Length and Fade Length share the row.
 * Row 2: offset dropdown (beat mode only) + playback dropdown with icons.
 * Emits whole values; the parent turns each into one undo step.
 */
import { FastForward } from 'lucide-vue-next';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import SpeedControl from '../SpeedControl.vue';
import type { SpeedConfig } from '~/utils/engine/types';
import type { Playback } from '~/utils/effects/types';
import { OFFSET_OPTIONS, PLAYBACK_OPTIONS } from './timing-options';

const props = defineProps<{
  /** Section length (steps: length of one step) incl. mode and offset. */
  length: SpeedConfig;
  playback: Playback;
  /** Steps variant: the fade length next to the step length. */
  fade?: SpeedConfig;
}>();

const emit = defineEmits<{
  'update:length': [SpeedConfig];
  'update:fade': [SpeedConfig];
  'update:playback': [Playback];
  'dropdown-open-change': [boolean];
}>();

/** Offset change (beats). */
function setOffset(value: string) {
  emit('update:length', { ...props.length, beatOffset: Number(value) });
}

/** Icon of a playback mode. */
function playbackIcon(p: Playback) {
  return PLAYBACK_OPTIONS.find(o => o.value === p)?.icon;
}
</script>

<template>
  <div class="flex flex-col gap-1.5" data-layer-timing>
    <!-- Row 1: length (steps: step length | fade length) -->
    <div v-if="fade" class="grid grid-cols-2 gap-2">
      <SpeedControl
        label="Step Length"
        :model-value="length"
        disable-offset
        @update:model-value="v => emit('update:length', v)"
        @dropdown-open-change="v => emit('dropdown-open-change', v)"
      />
      <SpeedControl
        label="Fade Length"
        :model-value="fade"
        disable-offset
        @update:model-value="v => emit('update:fade', v)"
        @dropdown-open-change="v => emit('dropdown-open-change', v)"
      />
    </div>
    <SpeedControl
      v-else
      :model-value="length"
      disable-offset
      unit="beats"
      @update:model-value="v => emit('update:length', v)"
      @dropdown-open-change="v => emit('dropdown-open-change', v)"
    />

    <!-- Row 2: offset | playback -->
    <div class="grid gap-2" :class="length.mode === 'beat' ? 'grid-cols-2' : 'grid-cols-1'">
      <div v-if="length.mode === 'beat'" class="flex items-center gap-1 min-w-0">
        <div class="h-8 w-8 shrink-0 flex items-center justify-center text-muted-foreground" title="Offset (beats)">
          <FastForward class="h-3.5 w-3.5" />
        </div>
        <Select
          :model-value="(length.beatOffset || 0).toString()"
          @update:model-value="v => setOffset(String(v))"
          @update:open="v => emit('dropdown-open-change', v)"
        >
          <SelectTrigger class="flex-1 min-w-0 !h-8 !min-h-8 py-0 px-2 text-xs font-mono" aria-label="Offset">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="opt in OFFSET_OPTIONS" :key="opt.value" :value="opt.value.toString()" class="text-xs font-mono">
              {{ opt.label }}
            </SelectItem>
          </SelectContent>
        </Select>
      </div>
      <Select
        :model-value="playback"
        @update:model-value="v => emit('update:playback', v as Playback)"
        @update:open="v => emit('dropdown-open-change', v)"
      >
        <SelectTrigger class="w-full min-w-0 !h-8 !min-h-8 py-0 px-2 text-xs" aria-label="Playback">
          <span class="flex items-center gap-1.5 min-w-0">
            <component :is="playbackIcon(playback)" class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span class="truncate">{{ PLAYBACK_OPTIONS.find(o => o.value === playback)?.label }}</span>
          </span>
        </SelectTrigger>
        <SelectContent>
          <SelectItem v-for="opt in PLAYBACK_OPTIONS" :key="opt.value" :value="opt.value" class="text-xs">
            <span class="flex items-center gap-1.5">
              <component :is="opt.icon" class="h-3.5 w-3.5 text-muted-foreground" />
              {{ opt.label }}
            </span>
          </SelectItem>
        </SelectContent>
      </Select>
    </div>
  </div>
</template>
