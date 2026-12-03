/**
 * DMX USB Pro messages: framing, the DMX packet's limits, replies and the
 * parser's recovery from bytes that are not messages.
 */
import { describe, expect, it } from 'vitest';
import {
  ProMessageParser, parseFirmwareVersion, parseSerialNumber, proGetParameters, proGetSerial, proMessage, proSendDmx,
} from './enttec-pro-protocol';

describe('DMX USB Pro messages', () => {
  it('frames a message with label and little-endian length', () => {
    expect([...proMessage(6, [1, 2, 3])]).toEqual([0x7e, 6, 3, 0, 1, 2, 3, 0xe7]);
    expect([...proGetParameters()]).toEqual([0x7e, 3, 2, 0, 0, 0, 0xe7]);
    expect([...proGetSerial()]).toEqual([0x7e, 10, 0, 0, 0xe7]);
  });

  it('sends a full universe behind start code 0', () => {
    const packet = proSendDmx(Uint8Array.from({ length: 512 }, (_, i) => i & 0xff));
    expect(packet.length).toBe(518);
    // Length 513 = 0x0201, start code, first and last channel, end byte.
    expect([...packet.subarray(0, 6)]).toEqual([0x7e, 6, 0x01, 0x02, 0, 0]);
    expect(packet[516]).toBe(255);
    expect(packet[517]).toBe(0xe7);
  });

  it('pads short universes to 24 channels and cuts long ones at 512', () => {
    const short = proSendDmx(Uint8Array.of(9, 8));
    expect(short.length).toBe(30);
    expect([...short.subarray(4, 8)]).toEqual([0, 9, 8, 0]);
    expect(proSendDmx(new Uint8Array(600)).length).toBe(518);
  });

  it('reads the firmware version and the BCD serial number', () => {
    expect(parseFirmwareVersion(Uint8Array.of(44, 1, 9, 1, 40))).toBe('1.44');
    expect(parseFirmwareVersion(Uint8Array.of(1))).toBeNull();
    expect(parseSerialNumber(Uint8Array.of(0x78, 0x56, 0x34, 0x12))).toBe('12345678');
    expect(parseSerialNumber(Uint8Array.of(0xff, 0xff, 0xff, 0xff))).toBeNull();
  });
});

describe('ProMessageParser', () => {
  it('joins messages split across chunks', () => {
    const parser = new ProMessageParser();
    const message = proMessage(3, [44, 1, 9, 1, 40]);
    expect(parser.push(message.subarray(0, 3))).toEqual([]);
    const [parsed] = parser.push(message.subarray(3));
    expect(parsed).toEqual({ label: 3, data: Uint8Array.of(44, 1, 9, 1, 40) });
  });

  it('skips noise, wrong end bytes and impossible lengths', () => {
    const parser = new ProMessageParser();
    const noise = [0x00, 0x7e, 0xff, 0xff, 0xff, 0x12, 0x7e, 3, 1, 0, 5, 0x00];
    const messages = parser.push(Uint8Array.from([...noise, ...proMessage(10, [1, 2, 3, 4])]));
    expect(messages).toEqual([{ label: 10, data: Uint8Array.of(1, 2, 3, 4) }]);
  });
});
