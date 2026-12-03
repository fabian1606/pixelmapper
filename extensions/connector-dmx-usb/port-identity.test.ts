/**
 * Port identities and suggestions: matching a stored interface, candidate
 * ports, claims between connectors and what is offered to the user.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { SerialPortHandle, SerialPortInfo } from '@pixelmapper/extension-api';
import {
  claimPort, describeIdentity, findPort, identityKey, identityOf, isDmxInterfaceCandidate, matchesIdentity, releasePort, toPortIdentity,
} from './port-identity';
import { unconnectedPorts } from './suggestions';
import { OPEN_DMX_PORT } from './testing/fake-serial';

/** A second interface of the same model. */
const SECOND: SerialPortInfo = { ...OPEN_DMX_PORT, id: '/dev/cu.usbserial-B7', serialNumber: 'B7' };
/** An ESP32 board (CP2102). */
const ESP: SerialPortInfo = { id: '/dev/cu.usbserial-0001', name: 'CP2102', usbVendorId: 0x10c4, usbProductId: 0xea60, serialNumber: '0001' };
/** The Open DMX as Web Serial describes it. */
const WEB: SerialPortInfo = { id: 'web-serial:1', name: null, usbVendorId: 0x0403, usbProductId: 0x6001, serialNumber: null };

const handle = (info: SerialPortInfo): SerialPortHandle => ({ info, open: async () => { throw new Error('not used'); } });

afterEach(() => {
  releasePort('a');
  releasePort('b');
});

describe('port identity', () => {
  it('matches by serial number, else by USB ids', () => {
    const stored = identityOf(OPEN_DMX_PORT);
    expect(matchesIdentity(OPEN_DMX_PORT, stored)).toBe(true);
    expect(matchesIdentity(SECOND, stored)).toBe(false);
    expect(matchesIdentity(ESP, stored)).toBe(false);
    // A config stored in the browser (no serial number) finds the interface in the desktop app and back.
    expect(matchesIdentity(OPEN_DMX_PORT, identityOf(WEB))).toBe(true);
    expect(matchesIdentity(WEB, stored)).toBe(true);
  });

  it('reads stored identities and describes them', () => {
    expect(toPortIdentity({ serialNumber: 'A6008XBO', usbVendorId: 1027, usbProductId: 24577, name: 'FT232R USB UART' })).toEqual(identityOf(OPEN_DMX_PORT));
    expect(toPortIdentity({ name: 'x' })).toBeNull();
    expect(toPortIdentity(null)).toBeNull();
    expect(describeIdentity(identityOf(OPEN_DMX_PORT))).toBe('FT232R USB UART · A6008XBO');
    expect(describeIdentity(identityOf(WEB))).toBe('USB serial 0403:6001');
    expect(identityKey(identityOf(OPEN_DMX_PORT))).toBe('A6008XBO');
    expect(identityKey(identityOf(WEB))).toBe('1027:24577');
  });

  it('gives two connectors of equal interfaces different ports', () => {
    const ports = [handle(WEB), handle({ ...WEB, id: 'web-serial:2' })];
    const identity = identityOf(WEB);
    const first = findPort(ports, identity, 'a')!;
    claimPort(first.info!.id, 'a');
    expect(findPort(ports, identity, 'b')!.info!.id).toBe('web-serial:2');
    // The owner finds its own port again; a released port is free.
    expect(findPort(ports, identity, 'a')!.info!.id).toBe('web-serial:1');
    releasePort('a');
    expect(findPort(ports, identity, 'b')!.info!.id).toBe('web-serial:1');
  });
});

describe('suggestions', () => {
  it('offers FTDI interfaces without a connector only', () => {
    expect(isDmxInterfaceCandidate(OPEN_DMX_PORT)).toBe(true);
    expect(isDmxInterfaceCandidate(ESP)).toBe(false);
    expect(unconnectedPorts([ESP, OPEN_DMX_PORT, SECOND], []).map(s => s.key)).toEqual(['A6008XBO', 'B7']);
    expect(unconnectedPorts([OPEN_DMX_PORT, SECOND], [identityOf(OPEN_DMX_PORT)]).map(s => s.key)).toEqual(['B7']);
  });

  it('counts one port per connector when interfaces cannot be told apart', () => {
    const two = [WEB, { ...WEB, id: 'web-serial:2' }];
    expect(unconnectedPorts(two, [identityOf(WEB)]).map(s => s.info.id)).toEqual(['web-serial:2']);
    expect(unconnectedPorts(two, [identityOf(WEB), identityOf(WEB)])).toEqual([]);
  });
});
