<script setup lang="ts">
/**
 * “Reconnect at IP” of an offline node's card: the node may have moved to
 * another IP the broadcast poll does not reach (other subnet, behind a
 * router). The entered IP is polled directly; the node keeps its card,
 * ports and devices once it answers there. Prefilled with the last known IP.
 */
import { computed, ref, watch } from 'vue';
import { isDeviceIp } from '../node-config/ipv4';

const props = defineProps<{
  /** Last known IP of the node (prefill). */
  ip: string | null;
}>();
const emit = defineEmits<{ reconnect: [ip: string] }>();

const draft = ref(props.ip ?? '');
// Follows the stored IP (e.g. after a submit) unless the user is typing something else.
watch(() => props.ip, (next) => { draft.value = next ?? ''; });

/** Valid device IP that differs from the stored one. */
const canSubmit = computed(() => isDeviceIp(draft.value) && draft.value.trim() !== props.ip);

function submit() {
  if (!canSubmit.value) return;
  emit('reconnect', draft.value.trim());
}
</script>

<template>
  <form class="flex items-center gap-1.5" data-reconnect-ip @submit.prevent="submit">
    <input
      v-model="draft"
      type="text"
      inputmode="decimal"
      placeholder="Node IP, e.g. 172.17.16.7"
      aria-label="Node IP"
      class="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 font-mono text-xs focus:outline-none focus:ring-1 focus:ring-ring"
    >
    <button
      type="submit"
      class="shrink-0 rounded border border-border px-2 py-1 text-xs transition-colors hover:bg-accent disabled:opacity-50"
      :disabled="!canSubmit"
      title="Poll this IP directly (for a node in another subnet or behind a router)"
    >
      Reconnect
    </button>
  </form>
</template>
