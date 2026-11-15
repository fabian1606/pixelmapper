<script setup lang="ts">
/**
 * Right-click menu of "Set up devices" (canvas and device rows): a list of
 * actions at the pointer. Closes on a pick, on Escape (without closing the
 * dialog) and on any pointer-down outside. Styled like the app's context
 * menus (extensions may not import the app's UI components).
 */
import { computed, onBeforeUnmount, onMounted } from 'vue';
import type { MenuItem } from './menu';

const props = defineProps<{ items: MenuItem[]; x: number; y: number }>();
const emit = defineEmits<{ close: [] }>();

/** Menu width (px) for keeping it inside the window. */
const WIDTH = 240;

/** Left edge, kept inside the window. */
const left = computed(() => Math.max(8, Math.min(props.x, window.innerWidth - WIDTH - 8)));

function run(item: MenuItem) {
  emit('close');
  item.action();
}
/** Escape closes the menu only (capture phase, before the dialog's handler). */
function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  event.stopImmediatePropagation();
  emit('close');
}
const onPointerDown = () => emit('close');
onMounted(() => {
  window.addEventListener('keydown', onKeydown, { capture: true });
  window.addEventListener('pointerdown', onPointerDown);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, { capture: true });
  window.removeEventListener('pointerdown', onPointerDown);
});
</script>

<template>
  <div
    class="fixed z-[160] rounded-md border border-border bg-popover p-1 shadow-md"
    :style="{ left: `${left}px`, top: `${props.y}px`, width: `${WIDTH}px` }"
    role="menu"
    data-setup-menu
    @pointerdown.stop
    @contextmenu.prevent
  >
    <button
      v-for="item in items"
      :key="item.label"
      type="button"
      role="menuitem"
      class="flex h-8 w-full items-center truncate rounded-sm px-2 text-left text-sm hover:bg-accent"
      :data-setup-menu-item="item.label"
      @click="run(item)"
    >
      {{ item.label }}
    </button>
  </div>
</template>
