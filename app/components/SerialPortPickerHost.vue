<script setup lang="ts">
/**
 * Serial port chooser of the desktop app (`requestSerialPortPick()`,
 * `app/composables/use-serial-port-picker.ts`, ADR 0003 step 3). Mounted once
 * in `app.vue`. Lists the present ports and re-reads them every second, so a
 * device plugged in while the dialog is open shows up. A click selects a row
 * (double-click connects right away); Connect confirms, closing cancels.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import {
  answerSerialPortPick,
  currentSerialPortPick,
  defaultSerialPortId,
  formatUsbId,
} from '~/composables/use-serial-port-picker';
import type { NativeSerialPort } from '~/platform/tauri/serial';

/** How often the port list is re-read while the dialog is open. */
const POLL_INTERVAL_MS = 1000;

const ports = ref<NativeSerialPort[]>([]);
const selectedId = ref<string | null>(null);
const loadError = ref<string | null>(null);
const loaded = ref(false);
let pollTimer: ReturnType<typeof setInterval> | null = null;

/** The selected port, if it is still present. */
const selected = computed(() => ports.value.find(p => p.id === selectedId.value) ?? null);

/** Re-reads the ports; keeps the selection while its port exists. */
async function refresh() {
  const request = currentSerialPortPick.value;
  if (!request) return;
  try {
    const next = await request.listPorts();
    if (currentSerialPortPick.value !== request) return;
    ports.value = next;
    loadError.value = null;
    if (!next.some(p => p.id === selectedId.value)) selectedId.value = defaultSerialPortId(next);
  }
  catch (e) {
    loadError.value = (e as Error)?.message ?? String(e);
  }
  finally {
    loaded.value = true;
  }
}

/** Starts polling for a new request, stops when none is shown. */
watch(currentSerialPortPick, (request) => {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  ports.value = [];
  selectedId.value = null;
  loadError.value = null;
  loaded.value = false;
  if (!request) return;
  void refresh();
  pollTimer = setInterval(refresh, POLL_INTERVAL_MS);
}, { immediate: true });

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer);
});

/** Confirms the selection. */
function connect(port: NativeSerialPort | null = selected.value) {
  if (port) answerSerialPortPick(port);
}

/** Closing without Connect cancels. */
function onOpenChange(open: boolean) {
  if (!open && currentSerialPortPick.value) answerSerialPortPick(null);
}
</script>

<template>
  <Dialog :open="!!currentSerialPortPick" @update:open="onOpenChange">
    <DialogContent v-if="currentSerialPortPick" :key="currentSerialPortPick.id" class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Select a serial port</DialogTitle>
        <DialogDescription>Choose the USB port your device is connected to.</DialogDescription>
      </DialogHeader>

      <div class="flex max-h-72 flex-col gap-1 overflow-y-auto" role="listbox" aria-label="Serial ports">
        <button
          v-for="port in ports"
          :key="port.id"
          type="button"
          role="option"
          :aria-selected="port.id === selectedId"
          class="flex flex-col items-start rounded-md px-3 py-2 text-left text-sm hover:bg-muted"
          :class="port.id === selectedId ? 'bg-muted' : ''"
          @click="selectedId = port.id"
          @dblclick="connect(port)"
        >
          <span class="font-medium">{{ port.name }}</span>
          <span class="font-mono text-xs text-muted-foreground">
            {{ port.id }}<template v-if="formatUsbId(port)"> · {{ formatUsbId(port) }}</template>
          </span>
        </button>
        <p v-if="loaded && !ports.length && !loadError" class="px-3 py-6 text-center text-sm text-muted-foreground">
          No serial ports found. Plug in the device; the list updates automatically.
        </p>
        <p v-if="loadError" class="px-3 py-2 text-sm text-destructive">{{ loadError }}</p>
      </div>

      <DialogFooter>
        <Button variant="outline" @click="answerSerialPortPick(null)">Cancel</Button>
        <Button :disabled="!selected" @click="connect()">Connect</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
