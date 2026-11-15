<script setup lang="ts">
/**
 * Patch tab of "Set up devices": mode per model, then the app's raw-mode
 * address grid (host view `addressGrid`) for the universes with placed
 * devices. Clicking a fixture selects it (its device blinks); dragging
 * moves it like in the raw mode, and the patch sync writes the address to a
 * placed device. "Auto-address in order" packs the placed devices gap-free
 * in canvas order (the order from Place); "Fix overlaps" keeps every valid
 * address and only moves overlapping devices. Fixtures without RDM stay
 * where they are. Everything applies immediately.
 */
import { computed } from 'vue';
import { useHostView } from '@pixelmapper/extension-api';
import type { DeviceRuntime } from '../../devices/device-runtime';
import { usePatchSession } from '../../devices/setup/use-patch-session';
import PatchModeList from './PatchModeList.vue';

const props = defineProps<{ runtime: DeviceRuntime }>();

const session = usePatchSession(props.runtime);
const AddressGrid = useHostView('addressGrid');
const selectedIds = computed(() => new Set(session.selected.value !== null ? [session.selected.value] : []));

/** Classes of the toolbar buttons. */
const BUTTON = 'h-7 rounded-md border border-border px-2.5 text-xs font-medium hover:bg-accent disabled:pointer-events-none disabled:opacity-50';
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col" data-patch-tab>
    <section v-if="session.groups.value.length" class="shrink-0 border-b border-border px-4 py-3">
      <h3 class="pb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Mode</h3>
      <PatchModeList :runtime="runtime" :groups="session.groups.value" :busy="session.busy.value" @mode="session.setMode" />
    </section>
    <div class="flex h-11 shrink-0 items-center gap-2 px-4">
      <h3 class="mr-auto text-xs font-semibold uppercase tracking-wider text-muted-foreground">Addresses</h3>
      <button
        type="button"
        :class="BUTTON"
        :disabled="session.busy.value || !session.groups.value.length"
        title="Give all placed devices gap-free addresses in canvas order"
        data-auto-address
        @click="session.readdress('pack')"
      >
        Auto-address in order
      </button>
      <button
        type="button"
        :class="BUTTON"
        :disabled="session.busy.value || !session.overlapCount.value"
        title="Keep valid addresses; move only overlapping devices to the next free gap"
        data-fix-overlaps
        @click="session.readdress('fix-overlaps')"
      >
        Fix overlaps
      </button>
    </div>
    <div class="flex min-h-0 flex-1 flex-col" data-patch-grid>
      <p v-if="!session.universes.value.length" class="px-4 text-xs text-muted-foreground">Place devices first: only placed devices can be addressed.</p>
      <component
        :is="AddressGrid"
        v-else-if="AddressGrid"
        :universes="session.universes.value"
        :selected-ids="selectedIds"
        @select="session.select"
      />
      <p v-else class="px-4 text-xs text-muted-foreground">The address grid is not available in this app.</p>
    </div>
    <footer class="flex h-14 shrink-0 items-center gap-2 border-t border-border px-4 text-xs tabular-nums">
      <span v-if="session.busy.value" class="text-muted-foreground">Writing to the devices…</span>
      <span v-else-if="session.overlapCount.value" class="text-destructive" data-patch-overlaps>{{ session.overlapCount.value }} fixtures overlap</span>
      <span v-else class="text-muted-foreground">No overlaps</span>
      <span v-if="session.errors.size" class="truncate text-destructive" :title="[...session.errors.values()].join('\n')" data-patch-errors>· {{ session.errors.size }} devices failed</span>
    </footer>
  </div>
</template>
