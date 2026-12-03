<script setup lang="ts">
/**
 * "Set up devices": the one place where RDM devices come into the project,
 * across all nodes, ports and universes (`architecture/rdm-device-setup.md`).
 *
 * 1. **Place** — which fixture each device is (device blinks → click).
 * 2. **Patch** — mode per model and addresses (raw-mode grid).
 *
 * Tabs switch freely. There is no draft, Save or Cancel: every action
 * applies immediately (Cmd+Z undoes it), closing keeps everything and
 * reopening continues where the user left off. Only the open tab is
 * mounted, so Identify of its device ends when switching tabs or closing.
 *
 * Mount it only while open (`v-if`). Teleported to `<body>` and styled like
 * the app's dialogs (extensions may not import the app's UI components);
 * `data-overlay-root` keeps the sidebar open.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import type { DeviceRuntime } from '../../devices/device-runtime';
import PatchTab from './PatchTab.vue';
import PlaceTab from './PlaceTab.vue';

defineProps<{ runtime: DeviceRuntime }>();
const emit = defineEmits<{ close: [] }>();

type Tab = 'place' | 'patch';
const TABS: { id: Tab; label: string }[] = [
  { id: 'place', label: '1 Place' },
  { id: 'patch', label: '2 Patch' },
];
const tab = ref<Tab>('place');

/** Escape closes. */
function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  event.stopPropagation();
  emit('close');
}
onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <Teleport to="body">
    <div data-overlay-root class="fixed inset-0 z-[150] flex items-center justify-center bg-black/80 p-4 animate-in fade-in-0" data-setup-dialog @click.self="emit('close')">
      <div role="dialog" aria-modal="true" aria-labelledby="pm-setup-title" class="flex h-[min(680px,90vh)] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-2xl animate-in fade-in-0 zoom-in-95">
        <header class="flex h-12 shrink-0 items-center gap-4 border-b border-border pl-4 pr-2">
          <h2 id="pm-setup-title" class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Set up devices</h2>
          <nav class="flex items-center gap-1" role="tablist">
            <button
              v-for="t in TABS"
              :key="t.id"
              type="button"
              role="tab"
              :aria-selected="tab === t.id"
              class="h-7 rounded-md px-3 text-sm font-medium transition-colors"
              :class="tab === t.id ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'"
              :data-setup-tab="t.id"
              @click="tab = t.id"
            >
              {{ t.label }}
            </button>
          </nav>
          <button type="button" class="ml-auto grid size-[26px] place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground" aria-label="Close" data-close @click="emit('close')">
            <svg class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </header>
        <PlaceTab v-if="tab === 'place'" :runtime="runtime" @patch="tab = 'patch'" />
        <PatchTab v-else :runtime="runtime" />
      </div>
    </div>
  </Teleport>
</template>
