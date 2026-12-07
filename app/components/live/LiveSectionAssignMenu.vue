<script setup lang="ts">
import type { ButtonChoice } from '~/utils/live/section-arrangement';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';

/**
 * Right-click menu of a section list row: "Assign to button" with one entry
 * per button of the section (number + what sits on it now). The row is the
 * default slot; further menu items go into the `items` slot.
 */
defineProps<{
  /** Buttons the row can be put on. */
  buttons: ButtonChoice[];
  /** Button the row is on right now (marked in the menu), or null. */
  current?: number | null;
}>();

const emit = defineEmits<{
  /** Put the row on this button number. */
  assign: [button: number];
}>();
</script>

<template>
  <ContextMenu>
    <ContextMenuTrigger as-child>
      <slot />
    </ContextMenuTrigger>
    <ContextMenuContent class="min-w-40">
      <ContextMenuSub>
        <ContextMenuSubTrigger :disabled="buttons.length === 0">Assign to button</ContextMenuSubTrigger>
        <ContextMenuSubContent class="max-h-72 overflow-y-auto">
          <ContextMenuItem
            v-for="b in buttons"
            :key="b.button"
            class="gap-2"
            :disabled="b.button === current"
            @select="emit('assign', b.button)"
          >
            <span class="w-5 tabular-nums font-medium">{{ b.button }}</span>
            <span class="truncate text-muted-foreground">
              {{ b.button === current ? 'here now' : (b.occupant || 'free') }}
            </span>
          </ContextMenuItem>
        </ContextMenuSubContent>
      </ContextMenuSub>
      <slot name="items" />
    </ContextMenuContent>
  </ContextMenu>
</template>
