/**
 * Desktop serial port chooser queue: request/answer order, preselection and
 * USB id formatting.
 */
import { describe, expect, it } from 'vitest';
import type { NativeSerialPort } from '~/platform/tauri/serial';
import {
  answerSerialPortPick,
  currentSerialPortPick,
  defaultSerialPortId,
  formatUsbId,
  requestSerialPortPick,
} from './use-serial-port-picker';

const ESP: NativeSerialPort = { id: '/dev/cu.usbserial-0001', name: 'CP2102', transport: 'usb', usbVendorId: 0x10c4, usbProductId: 0xea60 };
const BT: NativeSerialPort = { id: '/dev/cu.Bluetooth-Incoming-Port', name: 'cu.Bluetooth-Incoming-Port', transport: 'bluetooth' };
const S3: NativeSerialPort = { id: '/dev/cu.usbmodem1101', name: 'USB JTAG/serial debug unit', transport: 'usb', usbVendorId: 0x303a, usbProductId: 0x1001 };

const list = async () => [ESP, BT];

describe('serial port chooser', () => {
  it('shows requests one after another and resolves the answers', async () => {
    const first = requestSerialPortPick(list);
    const second = requestSerialPortPick(list);
    const firstId = currentSerialPortPick.value!.id;

    answerSerialPortPick(ESP);
    expect(currentSerialPortPick.value!.id).not.toBe(firstId);
    answerSerialPortPick(null);

    await expect(first).resolves.toBe(ESP);
    await expect(second).resolves.toBeNull();
    expect(currentSerialPortPick.value).toBeNull();
  });

  it('preselects the last chosen port, else the only USB port', async () => {
    // ESP was chosen last in the previous test.
    expect(defaultSerialPortId([BT, S3, ESP])).toBe(ESP.id);
    const pick = requestSerialPortPick(list);
    answerSerialPortPick(S3);
    await pick;
    expect(defaultSerialPortId([BT, ESP])).toBe(ESP.id);
    expect(defaultSerialPortId([BT])).toBeNull();
    expect(defaultSerialPortId([BT, S3, ESP])).toBe(S3.id);
  });

  it('formats USB ids as hex VID:PID', () => {
    expect(formatUsbId(ESP)).toBe('10c4:ea60');
    expect(formatUsbId(BT)).toBe('');
  });
});
