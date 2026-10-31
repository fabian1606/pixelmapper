<script setup lang="ts">
/**
 * Element chips of a layer (approved UX 1A, "Chips"): one chip per element
 * (steps: color swatch + number; motion/texture: kind icon + number), a "+"
 * chip at the end, and the trash on the right only when deleting is
 * possible (not the last step, rule 29).
 */
import type { Component } from 'vue';
import { Trash2 } from 'lucide-vue-next';

/** One chip. */
export interface ElementChip {
  id: string;
  /** Kind icon (motion, texture). */
  icon?: Component;
  /** CSS color of the swatch (steps). */
  swatch?: string | null;
  /** Tooltip, e.g. "Travel 1". */
  title?: string;
}

defineProps<{
  chips: ElementChip[];
  selectedId: string | null;
  canDelete: boolean;
  /** Tooltip of the "+" chip. */
  addTitle: string;
  /** Tooltip of the trash. */
  deleteTitle: string;
}>();

const emit = defineEmits<{
  select: [id: string];
  add: [];
  delete: [];
}>();
</script>

<template>
  <div class="flex items-center gap-2" data-element-chips>
    <div class="flex flex-1 min-w-0 flex-wrap items-center gap-1.5">
      <button
        v-for="(chip, i) in chips"
        :key="chip.id"
        type="button"
        class="h-8 min-w-10 px-2 rounded-md text-sm font-medium flex items-center justify-center gap-1.5 transition-all shrink-0 border-2"
        :class="selectedId === chip.id ? 'bg-accent border-primary text-primary' : 'bg-muted border-transparent hover:border-border text-foreground'"
        :title="chip.title"
        :aria-pressed="selectedId === chip.id"
        :data-chip="chip.id"
        @click="emit('select', chip.id)"
      >
        <span v-if="chip.swatch" class="h-3 w-3 rounded-sm ring-1 ring-white/15 shrink-0" :style="{ background: chip.swatch }" />
        <component :is="chip.icon" v-else-if="chip.icon" class="h-3.5 w-3.5 shrink-0" />
        {{ i + 1 }}
      </button>
      <button
        type="button"
        class="w-8 h-8 rounded-md text-sm font-medium flex items-center justify-center bg-transparent border-2 border-dashed border-border hover:bg-muted/50 text-muted-foreground shrink-0"
        :title="addTitle"
        :aria-label="addTitle"
        data-chip-add
        @click="emit('add')"
      >
        +
      </button>
    </div>
    <button
      v-if="canDelete"
      type="button"
      class="w-8 h-8 shrink-0 rounded-md flex items-center justify-center text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
      :title="deleteTitle"
      :aria-label="deleteTitle"
      data-chip-delete
      @click="emit('delete')"
    >
      <Trash2 class="w-4 h-4" />
    </button>
  </div>
</template>
