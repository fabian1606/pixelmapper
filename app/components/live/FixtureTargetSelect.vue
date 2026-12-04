<script setup lang="ts">
import { computed } from 'vue';
import { useEngineStore } from '~/stores/engine-store';

/**
 * Picker for a group or fixture target, as `group:<id>` / `fixture:<id>`
 * (the target model of the group dimmer and the select action). Emits the
 * raw value; '' = no target.
 */
defineProps<{
  /** Current value (`group:<id>`, `fixture:<id>` or ''). */
  value: string;
}>();

const emit = defineEmits<{
  (e: 'change', value: string): void;
}>();

const engineStore = useEngineStore();

/** Top-level groups (nodes with children), as the dimmer-group picker lists them. */
const groupNodes = computed(() =>
  (engineStore.sceneNodes as any[]).filter(n => n.children != null),
);
</script>

<template>
  <select
    class="w-full text-xs bg-background border border-border rounded px-2 py-1.5"
    :value="value"
    @change="(e) => emit('change', (e.target as HTMLSelectElement).value)"
  >
    <option value="">— choose group or fixture —</option>
    <optgroup v-if="groupNodes.length" label="Groups">
      <option v-for="node in groupNodes" :key="node.id" :value="`group:${node.id}`">
        {{ node.name }}
      </option>
    </optgroup>
    <optgroup label="Fixtures">
      <option v-for="f in engineStore.flatFixtures" :key="f.id" :value="`fixture:${f.id}`">
        {{ f.name }}
      </option>
    </optgroup>
  </select>
</template>
