<script setup lang="ts">
/**
 * One group of the effect panel: divider + small uppercase heading
 * ("TIMING", "SEGMENT", "ENVELOPE", …), then its content. The optional
 * `action` slot sits right in the heading (e.g. "Make solid", approved S-B).
 */
defineProps<{ title: string }>();
</script>

<template>
  <section class="flex flex-col gap-2 border-t border-border/60 pt-3 first:border-t-0 first:pt-0" :data-group="title">
    <div class="flex items-center justify-between gap-2 min-h-2.5">
      <h4 class="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground leading-none">{{ title }}</h4>
      <slot name="action" />
    </div>
    <slot />
  </section>
</template>
