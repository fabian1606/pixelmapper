/**
 * Fake platform serial port for tests: records what was written and which
 * signals were set (in order), and plays an interface that answers or stays
 * silent.
 */
import type {
  Platform, SerialApi, SerialConnection, SerialEvents, SerialOpenOptions, SerialOutputSignals, SerialPortHandle, SerialPortInfo,
  SharedGlobals,
} from '@pixelmapper/extension-api';

/** One thing the connector did with the port. */
export type PortAction =
  | { kind: 'write'; bytes: number[] }
  | { kind: 'signals'; signals: SerialOutputSignals };

/** Options of the fake. */
export interface FakeSerialOptions {
  /** Called for every write; returned bytes are delivered as received data in a later task. */
  answer?: (bytes: Uint8Array) => Uint8Array | null;
  /** Leaves `setSignals` out (a host before API 1.13). */
  withoutSignals?: boolean;
  /** Description of the port; with it the API also lists ports (API 1.14). */
  info?: SerialPortInfo;
}

/** An Enttec Open DMX USB as the desktop app lists it. */
export const OPEN_DMX_PORT: SerialPortInfo = {
  id: '/dev/cu.usbserial-A6008XBO', name: 'FT232R USB UART', usbVendorId: 0x0403, usbProductId: 0x6001, serialNumber: 'A6008XBO',
};

/** Installs a host stub that only provides `platform`. */
export function stubPlatform(serial: SerialApi | null): void {
  const platform: Platform = { kind: 'web', serial, midi: null, artnetBridge: null };
  globalThis.__PIXELMAPPER_SHARED__ = { vue: {}, pinia: {}, api: { platform } as unknown as SharedGlobals['api'] };
}

/** Creates the fake serial API and its recordings. */
export function fakeSerial(options: FakeSerialOptions = {}) {
  let events: SerialEvents | null = null;
  const actions: PortAction[] = [];
  const opened: SerialOpenOptions[] = [];
  /** `failWrites` makes every later write fail; the counters record calls. */
  const state = { failWrites: false, closeCalls: 0, requestCalls: 0, plugged: true };
  const close = async () => { state.closeCalls++; };

  const connection: SerialConnection = {
    write: async (data) => {
      if (state.failWrites) throw new Error('write failed');
      actions.push({ kind: 'write', bytes: [...data] });
      const reply = options.answer?.(data);
      if (reply) setTimeout(() => events?.onData(reply), 0);
    },
    close,
  };
  if (!options.withoutSignals) {
    (connection as { setSignals?: SerialConnection['setSignals'] }).setSignals = async (signals) => {
      actions.push({ kind: 'signals', signals });
    };
  }

  const handle: SerialPortHandle = {
    info: options.info,
    open: async (openOptions, ev) => {
      if (!state.plugged) throw Object.assign(new Error('serial port not found'), { name: 'NotFoundError' });
      opened.push(openOptions);
      events = ev;
      return connection;
    },
  };
  const api: SerialApi = {
    requestPort: async (): Promise<SerialPortHandle> => {
      state.requestCalls++;
      return handle;
    },
  };
  // `state.plugged = false` plays an unplugged interface: not listed, not openable.
  if (options.info) api.listPorts = async () => (state.plugged ? [handle] : []);

  return {
    api, connection, actions, opened, state,
    /** Writes recorded so far. */
    writes: () => actions.filter(a => a.kind === 'write').map(a => (a as { bytes: number[] }).bytes),
    /** Simulates an unplugged device. */
    drop: () => events?.onDrop(new Error('unplugged')),
  };
}
