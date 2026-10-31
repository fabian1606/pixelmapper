<script setup lang="ts">
/**
 * ORDER group of a pattern segment (approved UX PT-A): the Reassign button
 * (a session on the canvas: click fixtures in order; the button reads
 * "Done" while it runs and ends it) next to the Every dropdown (One by one,
 * Every 2nd / 3rd / 4th). The order source sits under "More" in MotionTab.
 */
import { computed } from 'vue';
import { Check, ListOrdered } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { DEFAULT_PATTERN } from '~/utils/effects/pattern';
import type { MotionSegment, PatternEvery } from '~/utils/effects/types';
import { PATTERN_EVERY } from './element-kinds';
import PanelGroup from './PanelGroup.vue';
import PanelSelectRow from './PanelSelectRow.vue';

const props = defineProps<{
  segment: MotionSegment;
  /** A Reassign session runs on this segment. */
  reassigning: boolean;
}>();

const emit = defineEmits<{
  'start-reassign': [];
  'finish-reassign': [];
  'set-every': [PatternEvery];
  'dropdown-open-change': [boolean];
}>();

const every = computed(() => props.segment.pattern?.every ?? DEFAULT_PATTERN.every);
const everyOptions = PATTERN_EVERY.map(o => ({ value: String(o.value), label: o.label }));

/** Reassign starts the session; "Done" ends it. */
function toggleReassign() {
  if (props.reassigning) emit('finish-reassign');
  else emit('start-reassign');
}
</script>

<template>
  <PanelGroup title="Order">
    <div class="grid grid-cols-2 gap-2">
      <Button
        :variant="reassigning ? 'default' : 'outline'"
        size="sm"
        class="h-8 text-xs gap-1.5"
        data-reassign
        :aria-pressed="reassigning"
        @click="toggleReassign"
      >
        <component :is="reassigning ? Check : ListOrdered" class="h-3.5 w-3.5" />
        {{ reassigning ? 'Done' : 'Reassign' }}
      </Button>
      <PanelSelectRow
        hide-label
        label="Every"
        :model-value="String(every)"
        :options="everyOptions"
        @update="v => emit('set-every', Number(v) as PatternEvery)"
        @dropdown-open-change="v => emit('dropdown-open-change', v)"
      />
    </div>
  </PanelGroup>
</template>
