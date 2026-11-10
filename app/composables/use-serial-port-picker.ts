/**
 * Promise-based serial port chooser of the desktop app (ADR 0003, step 3).
 *
 * The native counterpart of the browser's Web Serial chooser: the Tauri
 * platform's `requestPort()` calls `requestSerialPortPick()`, which queues a
 * request that `SerialPortPickerHost.vue` (mounted once in `app.vue`) shows.
 * It resolves with the chosen port, or `null` on cancel. Requests are shown
 * one after another. The web platform never calls it (the browser has its own
 * chooser), so the host stays invisible there.
 */
import { computed, shallowRef } from 'vue';
import type { NativeSerialPort } from '~/platform/tauri/serial';

/** A queued request with its port source and resolver. */
export interface PendingSerialPortPick {
  id: number;
  /** Re-reads the present ports (polled by the host for hot-plug). */
  listPorts: () => Promise<NativeSerialPort[]>;
  resolve: (port: NativeSerialPort | null) => void;
}

let nextId = 1;
/** Pending requests; the first one is visible. */
const queue = shallowRef<PendingSerialPortPick[]>([]);
/** Port chosen last in this session; preselected when it is present again. */
let lastPickedId: string | null = null;

/** The request currently shown, or `null`. */
export const currentSerialPortPick = computed(() => queue.value[0] ?? null);

/** Shows the chooser; resolves the chosen port or `null`. */
export function requestSerialPortPick(listPorts: () => Promise<NativeSerialPort[]>): Promise<NativeSerialPort | null> {
  return new Promise((resolve) => {
    queue.value = [...queue.value, { id: nextId++, listPorts, resolve }];
  });
}

/** Answers the visible request (called by the host component). */
export function answerSerialPortPick(port: NativeSerialPort | null): void {
  const [head, ...rest] = queue.value;
  if (!head) return;
  queue.value = rest;
  if (port) lastPickedId = port.id;
  head.resolve(port);
}

/**
 * Port to preselect: the one chosen last if present, else the only USB port
 * (an ESP on a USB-UART bridge), else none.
 */
export function defaultSerialPortId(ports: NativeSerialPort[]): string | null {
  if (lastPickedId && ports.some(p => p.id === lastPickedId)) return lastPickedId;
  const usb = ports.filter(p => p.transport === 'usb');
  return usb.length === 1 ? usb[0]!.id : null;
}

/** `VID:PID` in hex for USB ports (shown as secondary info), else `''`. */
export function formatUsbId(port: NativeSerialPort): string {
  if (port.usbVendorId == null || port.usbProductId == null) return '';
  const hex = (n: number) => n.toString(16).padStart(4, '0');
  return `${hex(port.usbVendorId)}:${hex(port.usbProductId)}`;
}
