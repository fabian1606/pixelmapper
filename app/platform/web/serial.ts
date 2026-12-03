/**
 * Web Serial implementation of the platform `SerialApi` (ADR 0003).
 *
 * Wraps a granted `SerialPort` behind the transport-shaped contract: a read
 * loop pushes chunks to `onData`, an unexpected end reports `onDrop`.
 * Chromium only; `createWebSerial()` returns `null` elsewhere.
 */
import type {
  SerialApi, SerialConnection, SerialEvents, SerialOpenOptions, SerialPortHandle, SerialPortInfo,
} from '@pixelmapper/extension-api';

/** Opens a granted Web Serial port and runs its read loop. */
async function openPort(port: SerialPort, options: SerialOpenOptions, events: SerialEvents): Promise<SerialConnection> {
  await port.open({ baudRate: options.baudRate, stopBits: options.stopBits ?? 1 });
  const writer = port.writable!.getWriter();
  const reader = port.readable!.getReader();
  let closing = false;

  // Read loop: forwards chunks until the reader ends; an end not caused by close() is a drop.
  const readLoopDone = (async () => {
    let dropError: Error | null = null;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          if (!closing) dropError = new Error('Serial port closed');
          break;
        }
        if (value) events.onData(value);
      }
    }
    catch (e) {
      if (!closing) dropError = e as Error;
    }
    finally {
      try { reader.releaseLock(); } catch { /* released */ }
    }
    if (dropError) events.onDrop(dropError);
  })();

  return {
    write: data => writer.write(data),
    // Web Serial applies signals right away; callers await them between writes.
    setSignals: signals => port.setSignals(signals),
    async close() {
      if (closing) return;
      closing = true;
      await reader.cancel().catch(() => {});
      await readLoopDone;
      try { writer.releaseLock(); } catch { /* not locked */ }
      try { await port.close(); } catch { /* already closed */ }
    },
  };
}

/** Ids of the granted ports seen so far (Web Serial ports have no id of their own). */
const portIds = new WeakMap<SerialPort, string>();
let nextPortId = 1;

/** Describes a granted port: USB ids only, the browser exposes no name or serial number. */
function portInfo(port: SerialPort): SerialPortInfo {
  let id = portIds.get(port);
  if (!id) {
    id = `web-serial:${nextPortId++}`;
    portIds.set(port, id);
  }
  const usb = port.getInfo?.() ?? {};
  return { id, name: null, usbVendorId: usb.usbVendorId ?? null, usbProductId: usb.usbProductId ?? null, serialNumber: null };
}

/** Wraps a granted port as a handle of the contract. */
function toHandle(port: SerialPort): SerialPortHandle {
  return { info: portInfo(port), open: (options, events) => openPort(port, options, events) };
}

/** Returns the Web Serial `SerialApi`, or `null` when the browser has no Web Serial. */
export function createWebSerial(): SerialApi | null {
  const serial = typeof navigator !== 'undefined' ? (navigator as Navigator & { serial?: Serial }).serial : undefined;
  if (!serial) return null;
  return {
    async requestPort(): Promise<SerialPortHandle> {
      return toHandle(await serial.requestPort());
    },
    // Ports granted earlier (also in former sessions) open without a user gesture.
    async listPorts(): Promise<SerialPortHandle[]> {
      return (await serial.getPorts()).map(toHandle);
    },
  };
}
