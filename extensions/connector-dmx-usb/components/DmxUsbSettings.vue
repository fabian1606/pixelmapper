<script setup lang="ts">
/**
 * USB DMX interface: the port it belongs to (with a button to pick another
 * one), interface type (detected or fixed) and what the connected interface
 * reported.
 */
import { computed } from 'vue';
import { PROTOCOL_LABELS, type DmxUsbConnector, type DmxUsbProtocolSetting } from '../dmx-usb-connector';
import { describeIdentity } from '../port-identity';

const props = defineProps<{ connector: DmxUsbConnector }>();
const emit = defineEmits<{ change: [patch: Record<string, unknown>] }>();

/** Choices of the interface type. */
const PROTOCOL_OPTIONS: { value: DmxUsbProtocolSetting; label: string }[] = [
  { value: 'auto', label: 'Auto-detect' },
  { value: 'enttec-pro', label: 'Enttec DMX USB Pro (and compatibles)' },
  { value: 'open-dmx', label: 'Enttec Open DMX USB (FTDI)' },
];

/** The interface this connector belongs to, e.g. `FT232R USB UART · A6008XBO`. */
const portLine = computed(() => {
  const identity = props.connector.portIdentity.value;
  return identity ? describeIdentity(identity) : null;
});

/** Status line of the connected interface, e.g. `DMX USB Pro · firmware 1.44 · S/N 02123456`. */
const deviceLine = computed(() => {
  const protocol = props.connector.activeProtocol.value;
  if (!protocol) return null;
  const info = props.connector.deviceInfo.value;
  const parts = [PROTOCOL_LABELS[protocol]];
  if (info?.firmware) parts.push(`firmware ${info.firmware}`);
  if (info?.serialNumber) parts.push(`S/N ${info.serialNumber}`);
  return parts.join(' · ');
});
</script>

<template>
  <div class="flex flex-col gap-1.5 text-xs">
    <div v-if="portLine" class="flex items-center gap-2 text-muted-foreground">
      <span class="flex-1 min-w-0 truncate" :title="portLine">Port: {{ portLine }}</span>
      <button
        type="button"
        class="shrink-0 px-2 py-0.5 rounded border border-border hover:bg-accent transition-colors"
        title="Use another port for this connector"
        @click="props.connector.choosePort()"
      >
        Choose port…
      </button>
    </div>
    <label class="text-xs text-muted-foreground">
      Interface type
      <select
        class="mt-1 w-full rounded border border-border bg-background text-xs px-2 py-1 focus:outline-none focus:ring-1 focus:ring-ring"
        :value="props.connector.protocol.value"
        @change="emit('change', { protocol: ($event.target as HTMLSelectElement).value })"
      >
        <option v-for="option in PROTOCOL_OPTIONS" :key="option.value" :value="option.value">{{ option.label }}</option>
      </select>
    </label>
    <div v-if="deviceLine" class="text-muted-foreground">
      Connected: {{ deviceLine }}
    </div>
    <p class="text-[10px] text-muted-foreground/80 leading-snug">
      Outputs one universe (map it below). Close other DMX software that uses this interface first.
    </p>
  </div>
</template>
