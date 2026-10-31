<script setup lang="ts">
/**
 * Floating timeline button (approved B-B): icon only on the panel surface,
 * `bottom-4`, 12 px left of the floating panel, tooltip "Timeline". The host
 * shows it only while an effect panel is open and the timeline is closed
 * (rule 21); a click opens the timeline and clears "manually closed".
 */
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ChartNoAxesGantt } from 'lucide-vue-next';

const emit = defineEmits<{ open: [] }>();
</script>

<template>
  <Tooltip>
    <TooltipTrigger as-child>
      <button
        type="button"
        class="grid size-9 place-items-center rounded-xl border border-border bg-background text-foreground shadow-lg hover:bg-muted"
        aria-label="Timeline"
        data-testid="timeline-button"
        @click="emit('open')"
      >
        <ChartNoAxesGantt class="size-4" />
      </button>
    </TooltipTrigger>
    <TooltipContent side="top">
      Timeline
    </TooltipContent>
  </Tooltip>
</template>
