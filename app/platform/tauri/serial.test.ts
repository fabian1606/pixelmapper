/**
 * Native serial of the Tauri platform: port chooser, channel events, ordered
 * raw-body writes, error mapping and close over mocked `invoke`/`Channel`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SerialEvents } from '@pixelmapper/extension-api';
import type { NativeSerialPort, SerialPortPicker } from './serial';

const invoke = vi.fn();

/** Stand-in for Tauri's `Channel`: tests push messages via `onmessage`. */
class FakeChannel<T> {
  onmessage: (data: T) => void = () => {};
}

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invoke(...args),
  Channel: FakeChannel,
}));

const { createTauriSerial, toSerialError } = await import('./serial');

const ESP: NativeSerialPort = { id: '/dev/cu.usbserial-0001', name: 'CP2102', transport: 'usb', usbVendorId: 0x10c4, usbProductId: 0xea60 };

/** Lets pending promise chains settle. */
const flush = () => new Promise(r => setTimeout(r, 0));

/** A chooser that picks the first listed port. */
const pickFirst: SerialPortPicker = async list => (await list())[0] ?? null;

/** Records events of an open connection. */
function recorder() {
  const data: number[][] = [];
  const drops: Error[] = [];
  const events: SerialEvents = { onData: c => data.push([...c]), onDrop: e => drops.push(e) };
  return { data, drops, events };
}

/** Answers `serial_list` with `[ESP]`, `serial_open` with `handle`, everything else with undefined. */
function answer(handle = 7) {
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === 'serial_list') return [ESP];
    if (cmd === 'serial_open') return handle;
    return undefined;
  });
}

/** Opens the ESP port; returns the connection and the channel passed to `serial_open`. */
async function openEsp(events: SerialEvents, baudRate = 921600) {
  const handle = await createTauriSerial(pickFirst).requestPort();
  const conn = await handle.open({ baudRate }, events);
  const [, args] = invoke.mock.calls.find(c => c[0] === 'serial_open')!;
  return { conn, args, channel: args.onEvent as FakeChannel<unknown> };
}

beforeEach(() => {
  invoke.mockReset();
});

describe('Tauri serial', () => {
  it('lets the chooser pick from the native list and opens with the baud rate', async () => {
    answer();
    const picker = vi.fn(pickFirst);
    const handle = await createTauriSerial(picker).requestPort();
    expect(picker).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith('serial_list');

    const conn = await handle.open({ baudRate: 115200 }, recorder().events);
    const [, args] = invoke.mock.calls.find(c => c[0] === 'serial_open')!;
    expect(args).toMatchObject({ id: ESP.id, baudRate: 115200, stopBits: 1 });
    // The native sink's token for this connection (handle 7, ADR 0005 P6).
    expect(conn.portToken).toBe('native-serial:7');
  });

  it('passes stop bits and sends signals in order with writes', async () => {
    answer();
    const handle = await createTauriSerial(pickFirst).requestPort();
    const conn = await handle.open({ baudRate: 250000, stopBits: 2 }, recorder().events);
    const [, args] = invoke.mock.calls.find(c => c[0] === 'serial_open')!;
    expect(args).toMatchObject({ baudRate: 250000, stopBits: 2 });

    // Not awaited one by one: the queue keeps break → data in order.
    const sent = [conn.setSignals!({ break: true }), conn.setSignals!({ break: false }), conn.write(new Uint8Array([0]))];
    await Promise.all(sent);
    const calls = invoke.mock.calls.filter(c => c[0] === 'serial_set_signals' || c[0] === 'serial_write');
    expect(calls.map(c => c[0])).toEqual(['serial_set_signals', 'serial_set_signals', 'serial_write']);
    expect(calls[0]![1]).toEqual({ handle: 7, signals: { break: true } });
  });

  it('lists the present ports as handles that open without the chooser', async () => {
    answer();
    const picker = vi.fn(pickFirst);
    const [listed] = await createTauriSerial(picker).listPorts!();
    expect(listed!.info).toEqual({ id: ESP.id, name: 'CP2102', usbVendorId: 0x10c4, usbProductId: 0xea60, serialNumber: null });
    await listed!.open({ baudRate: 115200 }, recorder().events);
    expect(picker).not.toHaveBeenCalled();
    expect(invoke.mock.calls.find(c => c[0] === 'serial_open')![1]).toMatchObject({ id: ESP.id });
  });

  it('rejects with NotFoundError when the chooser is cancelled', async () => {
    answer();
    await expect(createTauriSerial(async () => null).requestPort()).rejects.toMatchObject({ name: 'NotFoundError' });
  });

  it('forwards raw chunks and reports a drop once', async () => {
    answer();
    const rec = recorder();
    const { channel } = await openEsp(rec.events);

    channel.onmessage(new Uint8Array([0x5b, 0x62]).buffer);
    channel.onmessage([0x0a]); // small payloads may arrive as number arrays
    channel.onmessage({ kind: 'closed', message: 'serial port lost: broken pipe' });
    channel.onmessage(new Uint8Array([1]).buffer);
    channel.onmessage({ kind: 'closed', message: 'again' });

    expect(rec.data).toEqual([[0x5b, 0x62], [0x0a]]);
    expect(rec.drops.map(e => e.message)).toEqual(['serial port lost: broken pipe']);
  });

  it('writes raw bodies in call order with the handle header', async () => {
    answer(3);
    // The first write is slow; the second must still go out after it.
    let releaseFirst!: () => void;
    invoke.mockImplementation(async (cmd: string, body?: Uint8Array) => {
      if (cmd === 'serial_list') return [ESP];
      if (cmd === 'serial_open') return 3;
      if (cmd === 'serial_write' && body?.[0] === 1) await new Promise<void>(r => { releaseFirst = r; });
      return undefined;
    });
    const { conn } = await openEsp(recorder().events);

    const first = conn.write(new Uint8Array([1]));
    const second = conn.write(new Uint8Array([2]));
    await flush();
    expect(invoke.mock.calls.filter(c => c[0] === 'serial_write')).toHaveLength(1);
    releaseFirst();
    await Promise.all([first, second]);

    expect(invoke.mock.calls.filter(c => c[0] === 'serial_write')).toEqual([
      ['serial_write', new Uint8Array([1]), { headers: { 'x-handle': '3' } }],
      ['serial_write', new Uint8Array([2]), { headers: { 'x-handle': '3' } }],
    ]);
  });

  it('rejects a failed write without blocking the next one', async () => {
    answer();
    const { conn } = await openEsp(recorder().events);
    invoke.mockImplementationOnce(async () => { throw { kind: 'io', message: 'write failed' }; });
    await expect(conn.write(new Uint8Array([1]))).rejects.toMatchObject({ name: 'NetworkError', message: 'write failed' });
    await expect(conn.write(new Uint8Array([2]))).resolves.toBeUndefined();
  });

  it('maps a vanished device to NotFoundError on open', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'serial_list') return [ESP];
      throw { kind: 'notFound', message: 'serial port /dev/cu.usbserial-0001 not found' };
    });
    const handle = await createTauriSerial(pickFirst).requestPort();
    await expect(handle.open({ baudRate: 921600 }, recorder().events)).rejects.toMatchObject({ name: 'NotFoundError' });
  });

  it('closes once, after pending writes, and ignores later events and writes', async () => {
    answer(4);
    const rec = recorder();
    const { conn, channel } = await openEsp(rec.events);
    void conn.write(new Uint8Array([9]));
    await Promise.all([conn.close(), conn.close()]);

    const cmds = invoke.mock.calls.map(c => c[0]).filter(c => c !== 'serial_list' && c !== 'serial_open');
    expect(cmds).toEqual(['serial_write', 'serial_close']);
    expect(invoke).toHaveBeenLastCalledWith('serial_close', { handle: 4 });

    channel.onmessage(new Uint8Array([1]).buffer);
    channel.onmessage({ kind: 'closed', message: 'late' });
    expect(rec.data).toEqual([]);
    expect(rec.drops).toEqual([]);
    await expect(conn.write(new Uint8Array([1]))).rejects.toThrow();
  });

  it('names errors like Web Serial', () => {
    expect(toSerialError({ kind: 'notFound', message: 'gone' }).name).toBe('NotFoundError');
    expect(toSerialError({ kind: 'busy', message: 'busy' }).name).toBe('NetworkError');
    expect(toSerialError('plain').message).toBe('plain');
  });
});
