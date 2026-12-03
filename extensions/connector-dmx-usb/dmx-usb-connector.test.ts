/**
 * The USB DMX connector on the platform serial contract: detection of the
 * interface type, line settings, output per type, config and drops.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DmxUsbConnector } from './dmx-usb-connector';
import { PRO_LABEL_GET_PARAMETERS, PRO_LABEL_GET_SERIAL, PRO_LABEL_SEND_DMX, proMessage } from './enttec-pro-protocol';
import { identityOf } from './port-identity';
import { OPEN_DMX_PORT, fakeSerial, stubPlatform } from './testing/fake-serial';

/** Answers like a DMX USB Pro with firmware 1.44 and serial number 12345678. */
function proAnswers(bytes: Uint8Array): Uint8Array | null {
  if (bytes[1] === PRO_LABEL_GET_PARAMETERS) return proMessage(PRO_LABEL_GET_PARAMETERS, [44, 1, 9, 1, 40]);
  if (bytes[1] === PRO_LABEL_GET_SERIAL) return proMessage(PRO_LABEL_GET_SERIAL, [0x78, 0x56, 0x34, 0x12]);
  return null;
}

/** Waits for timers and promise callbacks. */
const wait = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

/** A connector with a short detection wait. */
function connector(id: string): DmxUsbConnector {
  const c = new DmxUsbConnector(id);
  c.detectTimeoutMs = 20;
  return c;
}

const open: DmxUsbConnector[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map(c => c.disconnect()));
  globalThis.__PIXELMAPPER_SHARED__ = undefined;
});

describe('DmxUsbConnector', () => {
  it('detects a DMX USB Pro and sends frames as messages', async () => {
    const serial = fakeSerial({ answer: proAnswers });
    stubPlatform(serial.api);
    const c = connector('d1');
    open.push(c);
    await c.connect();
    expect(c.status.value).toBe('connected');
    expect(c.activeProtocol.value).toBe('enttec-pro');
    expect(serial.opened).toEqual([{ baudRate: 250000, stopBits: 2 }]);
    await wait();
    expect(c.deviceInfo.value).toEqual({ firmware: '1.44', serialNumber: '12345678' });

    c.sendFrame(Uint8Array.from({ length: 512 }, (_, i) => (i === 0 ? 200 : 0)));
    await wait();
    const frame = serial.writes().at(-1)!;
    expect(frame.slice(0, 6)).toEqual([0x7e, PRO_LABEL_SEND_DMX, 0x01, 0x02, 0, 200]);
    // A Pro needs no break from the host.
    expect(serial.actions.some(a => a.kind === 'signals')).toBe(false);
  });

  it('falls back to Open DMX when nothing answers', async () => {
    const serial = fakeSerial();
    stubPlatform(serial.api);
    const c = connector('d2');
    open.push(c);
    c.connect();
    await wait(40);
    expect(c.activeProtocol.value).toBe('open-dmx');
    expect(c.deviceInfo.value).toBeNull();
    c.sendFrame(Uint8Array.of(11, 22));
    await wait(60);
    expect(serial.actions.some(a => a.kind === 'signals' && a.signals.break === true)).toBe(true);
    expect(serial.writes().some(w => w.length === 513 && w[1] === 11 && w[2] === 22)).toBe(true);
  });

  it('uses the chosen type without waiting for detection', async () => {
    const serial = fakeSerial();
    stubPlatform(serial.api);
    const c = DmxUsbConnector.fromConfig('d3', { protocol: 'enttec-pro', outputMapping: [4] });
    open.push(c);
    await c.connect();
    expect(c.activeProtocol.value).toBe('enttec-pro');
    expect(serial.opened).toEqual([{ baudRate: 57600 }]);
    expect(c.getConfig()).toMatchObject({ protocol: 'enttec-pro', outputCount: 1, outputMapping: [4] });
  });

  it('reopens the port when the type changes while connected', async () => {
    const serial = fakeSerial();
    stubPlatform(serial.api);
    const c = DmxUsbConnector.fromConfig('d4', { protocol: 'enttec-pro' });
    open.push(c);
    await c.connect();
    c.applyConfig({ protocol: 'open-dmx' });
    await wait(10);
    expect(serial.state.closeCalls).toBe(1);
    expect(serial.state.requestCalls).toBe(1);
    expect(serial.opened.at(-1)).toEqual({ baudRate: 250000, stopBits: 2 });
    expect(c.activeProtocol.value).toBe('open-dmx');
    // Unknown values are ignored.
    c.applyConfig({ protocol: 'artnet' });
    expect(c.protocol.value).toBe('open-dmx');
  });

  it('retries after a drop and stops on disconnect', async () => {
    const serial = fakeSerial({ answer: proAnswers });
    stubPlatform(serial.api);
    const c = connector('d5');
    await c.connect();
    serial.drop();
    expect(c.status.value).toBe('connecting');
    expect(c.errorMessage.value).toBe('unplugged');
    await c.disconnect();
    expect(c.status.value).toBe('disconnected');
    expect(c.activeProtocol.value).toBeNull();
    expect(serial.state.closeCalls).toBe(1);
  });

  it('remembers the chosen interface and connects to it without a chooser', async () => {
    const serial = fakeSerial({ info: OPEN_DMX_PORT });
    stubPlatform(serial.api);
    const first = connector('d8');
    expect(first.canAutoConnect()).toBe(false);
    await first.connect();
    expect(serial.state.requestCalls).toBe(1);
    expect(first.getConfig().port).toEqual(identityOf(OPEN_DMX_PORT));
    expect(first.canAutoConnect()).toBe(true);
    const config = first.getConfig();
    await first.disconnect();

    // Next app start: restored from the config, found in the port list.
    const restored = DmxUsbConnector.fromConfig('d8', config);
    restored.detectTimeoutMs = 20;
    open.push(restored);
    expect(restored.canAutoConnect()).toBe(true);
    await restored.connect();
    expect(restored.status.value).toBe('connected');
    expect(serial.state.requestCalls).toBe(1);
  });

  it('waits for an unplugged interface and connects when it appears', async () => {
    vi.useFakeTimers();
    try {
      const serial = fakeSerial({ info: OPEN_DMX_PORT });
      serial.state.plugged = false;
      stubPlatform(serial.api);
      const c = DmxUsbConnector.fromConfig('d9', { port: identityOf(OPEN_DMX_PORT), protocol: 'enttec-pro' });
      await c.connect();
      expect(c.status.value).toBe('connecting');
      expect(c.errorMessage.value).toMatch(/Waiting for FT232R USB UART · A6008XBO/);
      expect(serial.state.requestCalls).toBe(0);

      serial.state.plugged = true;
      await vi.advanceTimersByTimeAsync(2000);
      expect(c.status.value).toBe('connected');
      expect(c.errorMessage.value).toBeNull();
      await c.disconnect();
    }
    finally {
      vi.useRealTimers();
    }
  });

  it('looks for a known interface again after it was unplugged', async () => {
    vi.useFakeTimers();
    try {
      const serial = fakeSerial({ info: OPEN_DMX_PORT });
      stubPlatform(serial.api);
      const c = DmxUsbConnector.fromConfig('d10', { port: identityOf(OPEN_DMX_PORT), protocol: 'enttec-pro' });
      await c.connect();
      serial.state.plugged = false;
      serial.drop();
      // The retry fails with NotFoundError; the connector keeps waiting instead of asking for a click.
      await vi.advanceTimersByTimeAsync(4000);
      expect(c.status.value).toBe('connecting');
      serial.state.plugged = true;
      await vi.advanceTimersByTimeAsync(2000);
      expect(c.status.value).toBe('connected');
      await c.disconnect();
    }
    finally {
      vi.useRealTimers();
    }
  });

  it('explains missing serial ports and a host without break support', async () => {
    stubPlatform(null);
    const none = connector('d6');
    await none.connect();
    expect(none.status.value).toBe('error');
    expect(none.errorMessage.value).toMatch(/desktop app/);

    stubPlatform(fakeSerial({ withoutSignals: true }).api);
    const old = DmxUsbConnector.fromConfig('d7', { protocol: 'open-dmx' });
    await old.connect();
    expect(old.status.value).toBe('error');
    expect(old.errorMessage.value).toMatch(/serial break/);
  });
});
