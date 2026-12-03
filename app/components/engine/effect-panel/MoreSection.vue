<script setup lang="ts">
/**
 * "More" disclosure for rare options, in the style of ParamForm's "More"
 * (collapsed by default, chevron rotates). Session-local open state.
 * `autoOpen` (approved UX A-A) opens it by itself whenever a value inside
 * differs from its default, so such a setting is never hidden.
 */
import { ref, watch } from 'vue';
import { ChevronRight } from 'lucide-vue-next';

const props = defineProps<{ autoOpen?: boolean }>();

const open = ref(false);
watch(() => props.autoOpen, (v) => {
  if (v) open.value = true;
}, { immediate: true });
</script>

<template>
  <div class="flex flex-col gap-2 border-t border-border/60 pt-3">
    <button
      type="button"
      class="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground self-start"
      :aria-expanded="open"
      data-more
      @click.stop="open = !open"
    >
      <ChevronRight class="h-3.5 w-3.5 transition-transform" :class="open && 'rotate-90'" /> More
    </button>
    <div v-if="open" class="flex flex-col gap-3 pl-1" data-more-content>
      <slot />
    </div>
  </div>
</template>
