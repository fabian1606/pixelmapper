/**
 * Message format of the Enttec DMX USB Pro ("DMX USB Pro Widget API 1.44"):
 * `[0x7E][label][length u16 LE][data][0xE7]`. The widget stores the last
 * DMX packet and repeats it on the line by itself.
 */

/** First and last byte of every message. */
export const PRO_START = 0x7e;
export const PRO_END = 0xe7;

/** Message labels used here. */
export const PRO_LABEL_GET_PARAMETERS = 3;
export const PRO_LABEL_SEND_DMX = 6;
export const PRO_LABEL_GET_SERIAL = 10;

/** Channels in a universe, and the fewest the widget accepts per packet. */
const DMX_CHANNELS = 512;
const PRO_MIN_CHANNELS = 24;
/** Longest data block of a message (the widget's limit is 600 bytes). */
const PRO_MAX_DATA = 600;

/** A received message. */
export interface ProMessage {
  label: number;
  data: Uint8Array;
}

/** Builds one message. */
export function proMessage(label: number, data: Uint8Array | number[] = []): Uint8Array {
  const out = new Uint8Array(data.length + 5);
  out[0] = PRO_START;
  out[1] = label;
  out[2] = data.length & 0xff;
  out[3] = data.length >> 8;
  out.set(data, 4);
  out[out.length - 1] = PRO_END;
  return out;
}

/** "Output Only Send DMX" with start code 0; `channels` beyond 512 are cut, fewer than 24 are padded with 0. */
export function proSendDmx(channels: Uint8Array): Uint8Array {
  const count = Math.max(PRO_MIN_CHANNELS, Math.min(DMX_CHANNELS, channels.length));
  const data = new Uint8Array(count + 1);
  data.set(channels.subarray(0, count), 1);
  return proMessage(PRO_LABEL_SEND_DMX, data);
}

/** "Get Widget Parameters" without user configuration bytes. */
export function proGetParameters(): Uint8Array {
  return proMessage(PRO_LABEL_GET_PARAMETERS, [0, 0]);
}

/** "Get Widget Serial Number". */
export function proGetSerial(): Uint8Array {
  return proMessage(PRO_LABEL_GET_SERIAL);
}

/** Firmware version `major.minor` from a "Get Widget Parameters" reply, or null when too short. */
export function parseFirmwareVersion(data: Uint8Array): string | null {
  if (data.length < 2) return null;
  return `${data[1]}.${data[0]}`;
}

/** Serial number (BCD, least significant byte first) as text; null when unset or too short. */
export function parseSerialNumber(data: Uint8Array): string | null {
  if (data.length < 4) return null;
  const bytes = [data[3]!, data[2]!, data[1]!, data[0]!];
  if (bytes.every(b => b === 0xff)) return null;
  return bytes.map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Splits received bytes into messages. Bytes that do not form a message
 * (line noise, another device's output) are skipped one at a time.
 */
export class ProMessageParser {
  private buffer: number[] = [];

  /** Adds a chunk and returns the messages completed by it. */
  push(chunk: Uint8Array): ProMessage[] {
    for (const byte of chunk) this.buffer.push(byte);
    const messages: ProMessage[] = [];
    while (this.buffer.length > 0) {
      if (this.buffer[0] !== PRO_START) { this.buffer.shift(); continue; }
      if (this.buffer.length < 4) break;
      const length = this.buffer[2]! | (this.buffer[3]! << 8);
      if (length > PRO_MAX_DATA) { this.buffer.shift(); continue; }
      if (this.buffer.length < length + 5) break;
      if (this.buffer[length + 4] !== PRO_END) { this.buffer.shift(); continue; }
      messages.push({ label: this.buffer[1]!, data: Uint8Array.from(this.buffer.slice(4, 4 + length)) });
      this.buffer.splice(0, length + 5);
    }
    return messages;
  }
}
