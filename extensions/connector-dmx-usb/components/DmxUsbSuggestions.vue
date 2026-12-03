<script setup lang="ts">
/**
 * USB DMX interface suggestions on the Connectors page, Outputs tab (slot
 * `connections/outputs:before`): "USB DMX interface found: <name> —
 * Connect / Dismiss" for present interfaces without a connector. The port
 * list is read every two seconds while the page shows this. Renders nothing
 * while there is nothing to offer.
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { connectors, getPlatform, type SerialPortInfo } from '@pixelmapper/extension-api';
import { DmxUsbConnector } from '../dmx-usb-connector';
import { describeIdentity, type PortIdentity } from '../port-identity';
import { unconnectedPorts, useDismissedPorts, type PortSuggestion } from '../suggestions';

/** Interval of the port list refresh. */
const REFRESH_MS = 2000;

const ports = shallowRef<SerialPortInfo[]>([]);
const taken = shallowRef<PortIdentity[]>([]);
const error = ref<string | null>(null);
const { dismissed, dismiss, restore } = useDismissedPorts();

/** Reads the present ports and the interfaces that already have a connector. */
async function refresh() {
  const serial = getPlatform().serial;
  if (!serial?.listPorts) return;
  try {
    const handles = await serial.listPorts();
    ports.value = handles.flatMap(h => (h.info ? [h.info] : []));
    taken.value = connectors.list('dmx-usb')
      .flatMap(c => (c instanceof DmxUsbConnector && c.portIdentity.value ? [c.portIdentity.value] : []));
  }
  catch (e) {
    console.warn('[dmx-usb] cannot list serial ports:', e);
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  void refresh();
  timer = setInterval(refresh, REFRESH_MS);
});
onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
});

const unconnected = computed(() => unconnectedPorts(ports.value, taken.value));
const suggestions = computed(() => unconnected.value.filter(s => !dismissed.value.has(s.key)));
/** Dismissed interfaces that are plugged in right now. */
const hiddenKeys = computed(() => unconnected.value.filter(s => dismissed.value.has(s.key)).map(s => s.key));

/** Adds a connector for the interface and connects it (no port chooser: the port is known). */
function connect(suggestion: PortSuggestion) {
  try {
    const connector = DmxUsbConnector.fromConfig(crypto.randomUUID(), { port: suggestion.identity });
    connectors.add(connector);
    void connector.connect();
    error.value = null;
    void refresh();
  }
  catch (e) {
    console.error('[dmx-usb] cannot add the connector:', e);
    error.value = 'Use “+ USB DMX interface” above and choose the port there.';
  }
}
</script>

<template>
  <div
    v-if="suggestions.length || hiddenKeys.length || error"
    class="flex flex-col gap-2 px-3 py-2.5 rounded border border-border bg-background text-sm"
  >
    <div class="flex items-center gap-2">
      <span class="text-xs font-medium">USB DMX interfaces</span>
      <button
        v-if="hiddenKeys.length"
        class="text-[11px] text-muted-foreground hover:text-foreground underline-offset-2 hover:underline"
        @click="restore(hiddenKeys)"
      >
        Show dismissed ({{ hiddenKeys.length }})
      </button>
    </div>

    <div
      v-for="suggestion in suggestions"
      :key="suggestion.info.id"
      class="flex items-center gap-2 text-xs"
    >
      <span class="flex-1 min-w-0 truncate">
        USB DMX interface found: <span class="font-medium">{{ describeIdentity(suggestion.identity) }}</span>
      </span>
      <button
        class="shrink-0 px-2 py-1 rounded border border-primary/40 bg-primary/10 text-primary hover:bg-primary/20 transition-colors"
        @click="connect(suggestion)"
      >
        Connect
      </button>
      <button
        class="shrink-0 px-2 py-1 rounded border border-border hover:bg-accent transition-colors"
        @click="dismiss(suggestion.key)"
      >
        Dismiss
      </button>
    </div>
    <p v-if="error" class="text-[11px] text-destructive">{{ error }}</p>
  </div>
</template>
