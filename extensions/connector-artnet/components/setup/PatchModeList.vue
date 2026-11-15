<script setup lang="ts">
/**
 * Mode per model (Patch tab): one row per fixture definition of the placed
 * devices — "XBar 500 (25)" with a dropdown of the modes that map to an
 * RDM personality. Choosing a mode sets it on every fixture of that model
 * and writes it to the devices; differing modes show "Mixed".
 */
import { reactive, watch } from 'vue';
import type { FixtureDefinitionKey, RdmDefinitionMode } from '@pixelmapper/extension-api';
import type { DeviceRuntime } from '../../devices/device-runtime';
import { writableModes, type ModelGroup } from '../../devices/setup/patch';

const props = defineProps<{
  runtime: DeviceRuntime;
  groups: ModelGroup[];
  busy: boolean;
}>();
const emit = defineEmits<{ mode: [group: ModelGroup, modeIndex: number] }>();

/** Writable modes per definition (loaded once per definition). */
const modes = reactive(new Map<FixtureDefinitionKey, RdmDefinitionMode[]>());
watch(() => props.groups, (groups) => {
  for (const g of groups) {
    if (modes.has(g.key)) continue;
    modes.set(g.key, []);
    void writableModes(props.runtime, g).then(list => modes.set(g.key, list));
  }
}, { immediate: true });

function onChange(group: ModelGroup, event: Event) {
  const value = Number((event.target as HTMLSelectElement).value);
  if (Number.isInteger(value) && value !== group.modeIndex) emit('mode', group, value);
}
</script>

<template>
  <div class="flex flex-col gap-1" data-mode-list>
    <div v-for="g in groups" :key="g.key" class="flex h-8 items-center gap-3 text-sm" :data-mode-group="g.key">
      <span class="min-w-0 flex-1 truncate">{{ g.name }} <span class="text-muted-foreground">({{ g.fixtureIds.length }})</span></span>
      <select
        class="h-7 w-56 rounded-md border border-border bg-background px-2 text-xs disabled:opacity-50"
        :value="g.modeIndex ?? ''"
        :disabled="busy || !modes.get(g.key)?.length"
        :title="modes.get(g.key)?.length ? 'Mode of all fixtures of this model' : 'The modes of this model cannot be written over RDM'"
        data-mode-select
        @change="onChange(g, $event)"
      >
        <option v-if="g.modeIndex === null" value="" disabled>Mixed</option>
        <option v-for="m in modes.get(g.key) ?? []" :key="m.index" :value="m.index">{{ m.name }} ({{ m.channelCount }} ch)</option>
      </select>
    </div>
  </div>
</template>
