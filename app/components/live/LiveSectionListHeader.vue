<script setup lang="ts">
/**
 * Header of a section's content list: what the list holds (Presets, Layers,
 * Colors …), how it lands on the buttons, and an optional action on the right.
 */
defineProps<{
  /** What the list holds. */
  title: string;
  /** Summary line, e.g. "4 of 8 buttons · 1 hidden". */
  summary?: string;
}>();
</script>

<template>
  <div class="flex items-baseline gap-2">
    <span class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground shrink-0">{{ title }}</span>
    <span class="flex-1 min-w-0 truncate text-[10px] text-muted-foreground/60">{{ summary }}</span>
    <slot />
  </div>
</template>
