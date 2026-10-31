<script setup lang="ts">
/**
 * Length of a timed thing (`SpeedConfig`, plan D5): a square button cycles
 * beat/time mode, next to it the length — in beat mode a combobox (type a
 * number like "32" or "1/4", or pick from the list), in time mode a number
 * in ms. Optionally the beat offset below (the layer timing row renders the
 * offset itself, next to playback).
 */
import { computed, ref, watch } from 'vue';
import { Timer, Activity, ChevronDown, FastForward } from 'lucide-vue-next';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Label } from '@/components/ui/label';
import Replaceable from '~/components/extension-host/Replaceable.vue';
import type { SpeedConfig, SpeedMode } from '~/utils/engine/types';
import { BEAT_OPTIONS, OFFSET_OPTIONS, formatBeats, parseBeats } from './effect-panel/timing-options';

const props = defineProps<{
  modelValue: SpeedConfig;
  label?: string;
  /** Hides the offset row (fade lengths, or when the caller renders the offset). */
  disableOffset?: boolean;
  /** Unit shown inside the beat combobox (e.g. "beats"); omitted in half-width rows. */
  unit?: string;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: SpeedConfig): void;
  (e: 'dropdown-open-change', open: boolean): void;
}>();

/** Selectable timing modes, cycled by the mode button. */
const AVAILABLE_MODES: SpeedMode[] = ['beat', 'time'];

/** Switches beat ⇄ time. */
function cycleMode() {
  const currentIndex = AVAILABLE_MODES.indexOf(props.modelValue.mode);
  const nextMode = AVAILABLE_MODES[(currentIndex + 1) % AVAILABLE_MODES.length] || 'time';
  emit('update:modelValue', { ...props.modelValue, mode: nextMode });
}

/** Time mode: length in ms. */
function updateTimeMs(ms: number) {
  emit('update:modelValue', { ...props.modelValue, timeMs: Math.max(0, ms) });
}

/** Beat mode: length in beats (ignored when unchanged). */
function updateBeatValue(beat: number) {
  if (beat === props.modelValue.beatValue) return;
  emit('update:modelValue', { ...props.modelValue, beatValue: beat });
}

/** Beat offset. */
function updateBeatOffset(offset: number) {
  emit('update:modelValue', { ...props.modelValue, beatOffset: offset });
}

// ── Beat combobox ──────────────────────────────────────────────────────────

/** The beat input (the unit next to it focuses it on click). */
const beatInput = ref<HTMLInputElement | null>(null);

/** Text in the combobox input; follows the model unless the user is typing. */
const beatText = ref(formatBeats(props.modelValue.beatValue));
watch(() => props.modelValue.beatValue, (v) => { beatText.value = formatBeats(v); });

/** Applies the typed text; invalid input snaps back to the current value. */
function commitBeatText() {
  const v = parseBeats(beatText.value);
  if (v === null) beatText.value = formatBeats(props.modelValue.beatValue);
  else updateBeatValue(v);
}

const ActiveIcon = computed(() => (props.modelValue.mode === 'beat' ? Activity : Timer));
</script>

<template>
  <div class="flex flex-col gap-1.5 w-full min-w-0">
    <div v-if="label" class="flex justify-between items-center h-4">
      <Label class="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider leading-none">{{ label }}</Label>
    </div>

    <div class="flex items-center gap-1 min-w-0">
      <button
        class="flex-shrink-0 h-8 w-8 rounded-md border border-input bg-muted/50 hover:bg-accent flex items-center justify-center text-muted-foreground hover:text-foreground transition-all shadow-xs focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] focus-visible:outline-none"
        :title="`Mode: ${modelValue.mode}`"
        @click="cycleMode"
      >
        <component :is="ActiveIcon" class="w-4 h-4" />
      </button>

      <div v-if="modelValue.mode === 'time'" class="flex-1 min-w-0 h-8">
        <Replaceable
          name="pm.numberInput"
          :model-value="modelValue.timeMs"
          unit="ms"
          :min="0"
          :step="50"
          @update:model-value="updateTimeMs"
        />
      </div>

      <!-- Beat mode: combobox (type or pick) -->
      <div
        v-else
        class="flex-1 min-w-0 h-8 flex items-center rounded-md border border-input bg-background shadow-xs focus-within:border-ring focus-within:ring-ring/50 focus-within:ring-[3px]"
        data-length-combobox
      >
        <!-- The input is as wide as its text, so the unit sits right after the number (mockup 1A). -->
        <input
          ref="beatInput"
          v-model="beatText"
          class="min-w-0 h-full bg-transparent pl-2 text-xs font-mono outline-none"
          :class="unit ? 'shrink' : 'flex-1'"
          :style="unit ? { width: `calc(${Math.max(beatText.length, 1)}ch + 0.5rem + 2px)` } : undefined"
          inputmode="decimal"
          aria-label="Length in beats"
          @keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
          @keydown.escape.prevent="beatText = formatBeats(modelValue.beatValue)"
          @blur="commitBeatText"
        >
        <span
          v-if="unit"
          class="flex-1 min-w-0 h-full flex items-center pl-1 text-[11px] text-muted-foreground select-none cursor-text"
          data-length-unit
          @click="beatInput?.focus()"
        >{{ unit }}</span>
        <DropdownMenu @update:open="v => emit('dropdown-open-change', v)">
          <DropdownMenuTrigger as-child>
            <button class="h-full px-1.5 border-l border-input text-muted-foreground hover:text-foreground" title="Pick a length" aria-label="Pick a length">
              <ChevronDown class="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" class="min-w-20">
            <DropdownMenuItem v-for="opt in BEAT_OPTIONS" :key="opt.value" class="text-xs font-mono" @click="updateBeatValue(opt.value)">
              {{ opt.label }}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>

    <div v-if="modelValue.mode === 'beat' && !disableOffset" class="flex items-center gap-1 mt-0.5">
      <div class="flex-shrink-0 h-8 w-8 flex items-center justify-center text-muted-foreground" title="Offset (beats)">
        <FastForward class="w-3.5 h-3.5" />
      </div>
      <Select
        :model-value="(modelValue.beatOffset || 0).toString()"
        @update:model-value="v => updateBeatOffset(Number(v))"
        @update:open="v => emit('dropdown-open-change', v)"
      >
        <SelectTrigger class="flex-1 !h-8 !min-h-8 py-0 text-xs px-2 font-mono">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem v-for="opt in OFFSET_OPTIONS" :key="opt.value" :value="opt.value.toString()">{{ opt.label }}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  </div>
</template>
