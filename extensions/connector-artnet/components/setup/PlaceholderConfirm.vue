<script setup lang="ts">
/**
 * Confirmation before "Set up devices" adds fixtures to the project: the
 * devices without a fixture, counted per model ("XBAR500 LED Tube × 12").
 * **Add N fixtures** creates them in a row below the scene; **Not now**
 * keeps the project as it is (the devices stay in the queue and can be
 * placed on existing fixtures or added one by one). Shown over the Place
 * tab; Escape = Not now (without closing the dialog).
 */
import { computed, onBeforeUnmount, onMounted } from 'vue';
import type { PlaceholderPlan } from '../../devices/setup/place';

const props = defineProps<{ plan: PlaceholderPlan }>();
const emit = defineEmits<{ confirm: []; dismiss: [] }>();

const count = computed(() => props.plan.devices.length);

/** Escape = Not now (capture phase, before the dialog's handler). */
function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  event.stopImmediatePropagation();
  emit('dismiss');
}
onMounted(() => window.addEventListener('keydown', onKeydown, { capture: true }));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown, { capture: true }));
</script>

<template>
  <div class="absolute inset-0 z-10 flex items-center justify-center bg-background/70 p-6 backdrop-blur-[2px]" data-placeholder-confirm>
    <div role="alertdialog" aria-labelledby="pm-placeholder-title" class="w-full max-w-sm rounded-xl border border-border bg-background p-5 shadow-xl">
      <h3 id="pm-placeholder-title" class="text-sm font-semibold">Add fixtures to the project?</h3>
      <p class="mt-1.5 text-xs text-muted-foreground">
        {{ count }} {{ count === 1 ? 'device has' : 'devices have' }} no fixture yet. They are added in a row below the scene; you can arrange them afterwards.
      </p>
      <ul class="mt-3 flex flex-col gap-1 text-sm">
        <li v-for="m in plan.byModel" :key="m.name" class="flex items-center justify-between gap-3">
          <span class="truncate">{{ m.name }}</span>
          <span class="shrink-0 tabular-nums text-muted-foreground">× {{ m.count }}</span>
        </li>
      </ul>
      <div class="mt-5 flex justify-end gap-2">
        <button type="button" class="h-8 rounded-md border border-border px-3 text-sm font-medium hover:bg-accent" data-placeholder-dismiss @click="emit('dismiss')">Not now</button>
        <button type="button" class="h-8 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90" data-placeholder-add @click="emit('confirm')">
          Add {{ count }} {{ count === 1 ? 'fixture' : 'fixtures' }}
        </button>
      </div>
    </div>
  </div>
</template>
