<script setup lang="ts">
/**
 * RDM line above the output connectors (slot `connections/outputs:before`):
 * "RDM · 31 devices · 3 universes · 6 not placed", **Scan** (full RDM
 * discovery on every port of every node) and **Set up devices…** (the
 * setup dialog — the only way devices come into the project). Hidden until
 * at least one Art-Net node connector exists.
 */
import { computed, ref } from 'vue';
import { listFixtures } from '@pixelmapper/extension-api';
import { getDeviceRuntime } from '../../devices/device-runtime';
import { linkedFixturesOf } from '../../devices/link';
import { portUniverse } from '../../devices/node-ports';
import { scanAll, setupDeviceList } from '../../devices/setup/setup-devices';
import { activeNodeConnectors } from '../../node/node-connector';
import SetupDevicesDialog from './SetupDevicesDialog.vue';

const runtime = getDeviceRuntime();
const visible = computed(() => !!runtime && activeNodeConnectors.size > 0);

const ready = computed(() => (runtime ? setupDeviceList(runtime.store).ready : []));
const universes = computed(() => new Set(ready.value.map(d => portUniverse(d.nodeId, d.port)).filter(u => u !== null)).size);
const unplaced = computed(() => {
  const placed = new Set(linkedFixturesOf(listFixtures()).filter(f => f.link.state === 'linked').map(f => f.link.uid));
  return ready.value.filter(d => !placed.has(d.uid)).length;
});
const summary = computed(() => {
  const n = ready.value.length;
  if (!n) return 'No devices found';
  const parts = [`${n} ${n === 1 ? 'device' : 'devices'}`, `${universes.value} ${universes.value === 1 ? 'universe' : 'universes'}`];
  if (unplaced.value) parts.push(`${unplaced.value} not placed`);
  return parts.join(' · ');
});

const scanning = ref(false);
const error = ref<string | null>(null);
async function scan() {
  if (!runtime || scanning.value) return;
  scanning.value = true;
  error.value = null;
  try {
    await scanAll(runtime);
  }
  catch (err) {
    error.value = (err as Error).message ?? String(err);
  }
  finally {
    scanning.value = false;
  }
}

const open = ref(false);

/** Classes of the small buttons. */
const BUTTON = 'h-7 rounded-md border px-2.5 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50';
</script>

<template>
  <div v-if="visible" class="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2" data-rdm-setup-bar>
    <span class="text-xs font-semibold">RDM</span>
    <span class="text-xs text-muted-foreground tabular-nums" data-rdm-summary>{{ summary }}</span>
    <span v-if="error" class="text-xs text-destructive" data-rdm-scan-error>{{ error }}</span>
    <span class="ml-auto flex items-center gap-1.5">
      <button
        type="button"
        :class="[BUTTON, 'border-border hover:bg-accent']"
        :disabled="scanning"
        title="Search all ports of all nodes for RDM devices"
        data-rdm-scan
        @click="scan"
      >
        {{ scanning ? 'Scanning…' : 'Scan' }}
      </button>
      <button
        type="button"
        :class="[BUTTON, 'border-primary bg-primary text-primary-foreground hover:bg-primary/90']"
        :disabled="!ready.length"
        title="Place the devices on the canvas and set their modes and addresses"
        data-rdm-setup
        @click="open = true"
      >
        Set up devices…
      </button>
    </span>
    <SetupDevicesDialog v-if="open && runtime" :runtime="runtime" @close="open = false" />
  </div>
</template>
