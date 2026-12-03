/**
 * Native serial ports for the Tauri platform (ADR 0003, step 3).
 *
 * WKWebView has no Web Serial, so this calls the `serial_*` commands of
 * `src-tauri/src/serial.rs`. The contract's `requestPort()` corresponds to the
 * browser's port chooser; natively the ports are listed by `serial_list` and a
 * host-provided picker (`SerialPortPicker`, the in-app dialog of
 * `use-serial-port-picker.ts`) lets the user choose one. Received chunks
 * stream over a Tauri channel (raw `ArrayBuffer`s, then at most one
 * `{ kind: 'closed' }` notice); writes are raw IPC bodies, sent one after
 * another per connection because Tauri runs async commands concurrently.
 */
import { Channel, invoke } from '@tauri-apps/api/core';
import type {
  SerialApi, SerialConnection, SerialEvents, SerialOpenOptions, SerialOutputSignals, SerialPortHandle, SerialPortInfo,
} from '@pixelmapper/extension-api';

/**
 * Prefix of a native connection's `portToken` (mirror of `PORT_TOKEN_PREFIX`
 * in `src-tauri/src/serial.rs`): the native `serial-esp` sink resolves
 * `native-serial:<handle>` to the open port (ADR 0005 P6).
 */
export const NATIVE_PORT_TOKEN_PREFIX = 'native-serial:';

/** A port as listed by `serial_list`. */
export interface NativeSerialPort {
  /** OS path (`/dev/cu.usbserial-0001`, `COM3`); also the id for `serial_open`. */
  id: string;
  /** USB product name, else the path without `/dev/`. */
  name: string;
  transport: 'usb' | 'pci' | 'bluetooth' | 'unknown';
  usbVendorId?: number | null;
  usbProductId?: number | null;
  manufacturer?: string | null;
  serialNumber?: string | null;
}

/** Shows the native port chooser; resolves the chosen port or `null` when cancelled. */
export type SerialPortPicker = (listPorts: () => Promise<NativeSerialPort[]>) => Promise<NativeSerialPort | null>;

/** Error shape returned by the `serial_*` commands. */
interface NativeSerialError {
  kind: 'notFound' | 'busy' | 'closed' | 'invalidInput' | 'io';
  message: string;
}

/** Message on the read channel: a raw chunk or the final drop notice. */
type ChannelMessage = ArrayBuffer | number[] | { kind: 'closed'; message: string };

/**
 * Converts a command error into an `Error` named like Web Serial's DOMExceptions:
 * `NotFoundError` = the device is gone (contract), `NetworkError` = open/write failed.
 */
export function toSerialError(e: unknown): Error {
  const native = e as Partial<NativeSerialError> | null;
  const message = typeof e === 'string' ? e : native?.message ?? String(e);
  const error = new Error(message);
  error.name = native?.kind === 'notFound' ? 'NotFoundError' : native?.kind === 'invalidInput' ? 'TypeError' : 'NetworkError';
  return error;
}

/** Error for a cancelled chooser (same name and text as Chromium's). */
function noPortSelected(): Error {
  const error = new Error('No port selected by the user.');
  error.name = 'NotFoundError';
  return error;
}

/** Opens a native port and wires its channel to the contract's events. */
async function openPort(port: NativeSerialPort, options: SerialOpenOptions, events: SerialEvents): Promise<SerialConnection> {
  /** Set by `close()`; later channel messages are ignored. */
  let closed = false;
  /** Set when the native side reported a drop; writes fail from then on. */
  let dropped = false;

  const channel = new Channel<ChannelMessage>();
  channel.onmessage = (msg) => {
    if (closed || dropped) return;
    if (msg instanceof ArrayBuffer) events.onData(new Uint8Array(msg));
    else if (Array.isArray(msg)) events.onData(Uint8Array.from(msg));
    else if (msg?.kind === 'closed') {
      dropped = true;
      events.onDrop(new Error(msg.message || 'Serial port closed'));
    }
  };

  let handle: number;
  try {
    handle = await invoke<number>('serial_open', {
      id: port.id, baudRate: options.baudRate, stopBits: options.stopBits ?? 1, onEvent: channel,
    });
  }
  catch (e) {
    throw toSerialError(e);
  }

  /** Tail of the write queue; never rejects so one failed write does not block the next. */
  let queue: Promise<void> = Promise.resolve();
  let closing: Promise<void> | null = null;

  /** Runs one native command after the ones queued before it (writes and signals keep their order). */
  const enqueue = (command: () => Promise<void>): Promise<void> => {
    // Commands queued before close() still go out; later ones reject right away.
    if (closed) return Promise.reject(toSerialError({ kind: 'closed', message: 'Serial port closed' }));
    const result = queue.then(async () => {
      if (dropped) throw toSerialError({ kind: 'closed', message: 'Serial port closed' });
      try {
        await command();
      }
      catch (e) {
        throw toSerialError(e);
      }
    });
    queue = result.catch(() => {});
    return result;
  };

  return {
    // Resolved natively by `SerialPorts::writer_by_token` (`serial.rs`, `PORT_TOKEN_PREFIX`).
    portToken: `${NATIVE_PORT_TOKEN_PREFIX}${handle}`,
    write: data => enqueue(() => invoke<void>('serial_write', data, { headers: { 'x-handle': String(handle) } })),
    setSignals: (signals: SerialOutputSignals) => enqueue(() => invoke<void>('serial_set_signals', { handle, signals })),
    close() {
      // Pending writes go out first (an OTA end marker, a last frame); idempotent.
      closing ??= (async () => {
        closed = true;
        await queue;
        await invoke('serial_close', { handle }).catch((e: unknown) => console.warn('[serial] close failed:', e));
      })();
      return closing;
    },
  };
}

/** The contract's description of a native port. */
function portInfo(port: NativeSerialPort): SerialPortInfo {
  return {
    id: port.id,
    name: port.name || null,
    usbVendorId: port.usbVendorId ?? null,
    usbProductId: port.usbProductId ?? null,
    serialNumber: port.serialNumber ?? null,
  };
}

/**
 * Wraps a listed port as a handle. Reopening by path works as long as the
 * device stays plugged in; once it is gone `serial_open` fails with
 * `notFound` → `NotFoundError`.
 */
function toHandle(port: NativeSerialPort): SerialPortHandle {
  return { info: portInfo(port), open: (options, events) => openPort(port, options, events) };
}

/** Creates the native `SerialApi`; `pickPort` is the chooser shown by `requestPort()`. */
export function createTauriSerial(pickPort: SerialPortPicker): SerialApi {
  /** Lists the present ports for the chooser. */
  const listPorts = async () => {
    try {
      return await invoke<NativeSerialPort[]>('serial_list');
    }
    catch (e) {
      throw toSerialError(e);
    }
  };

  return {
    async requestPort(): Promise<SerialPortHandle> {
      const port = await pickPort(listPorts);
      if (!port) throw noPortSelected();
      return toHandle(port);
    },
    // Every present port can be opened natively without a chooser.
    async listPorts(): Promise<SerialPortHandle[]> {
      return (await listPorts()).map(toHandle);
    },
  };
}
