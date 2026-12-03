/**
 * The two ways a USB DMX interface is fed, behind one surface:
 *
 * - `EnttecProOutput`: the widget has its own controller; every new frame is
 *   one message and the widget repeats it on the line.
 * - `OpenDmxOutput`: the interface is only a USB serial converter (FTDI), so
 *   the host makes the DMX512 signal itself: break, mark, start code and 512
 *   slots at 250 000 baud 8N2, repeated all the time.
 */
import type { SerialConnection } from '@pixelmapper/extension-api';
import { proSendDmx } from './enttec-pro-protocol';

/** Channels in a universe. */
const DMX_CHANNELS = 512;

/** Feeds one open interface with frames. */
export interface DmxUsbOutput {
  /** Starts sending (Open DMX: the refresh loop). */
  start(): void;
  /** Takes the newest universe (up to 512 bytes, copied). Never blocks. */
  setFrame(channels: Uint8Array): void;
  /** Stops sending; resolves once nothing is written any more. */
  stop(): Promise<void>;
}

// ── Enttec DMX USB Pro ──────────────────────────────

/** Sends each new frame as one message; frames arriving during a write replace each other (latest wins). */
export class EnttecProOutput implements DmxUsbOutput {
  private pending: Uint8Array | null = null;
  private running = false;
  private writing: Promise<void> | null = null;

  constructor(private connection: SerialConnection, private onError: (error: Error) => void) {}

  start(): void {
    this.running = true;
  }

  setFrame(channels: Uint8Array): void {
    if (!this.running) return;
    this.pending = proSendDmx(channels);
    this.writing ??= this.flush();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.pending = null;
    await this.writing;
  }

  /** Writes pending messages one after another until none is left. */
  private async flush(): Promise<void> {
    try {
      while (this.running && this.pending) {
        const message = this.pending;
        this.pending = null;
        await this.connection.write(message);
      }
    }
    catch (e) {
      if (this.running) this.onError(e as Error);
    }
    finally {
      this.writing = null;
    }
  }
}

// ── Open DMX ────────────────────────────────────────

/** Length of the break (the standard asks for at least 92 µs; timers are not finer than 1 ms). */
export const OPEN_DMX_BREAK_MS = 1;
/**
 * Wait after handing a packet to the port: 513 slots take 22.6 ms on the
 * line, and the next break must not start before the last slot left the
 * interface's buffer. Gives about 33 frames per second.
 */
export const OPEN_DMX_FRAME_MS = 26;

/** Waits `ms` milliseconds. */
export type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Repeats the newest frame as a DMX512 packet until stopped. */
export class OpenDmxOutput implements DmxUsbOutput {
  /** Start code 0 + 512 slots. */
  private packet = new Uint8Array(DMX_CHANNELS + 1);
  private running = false;
  private loop: Promise<void> | null = null;
  /** Packets written so far (status line, tests). */
  framesSent = 0;

  constructor(
    private connection: SerialConnection,
    private onError: (error: Error) => void,
    private sleep: Sleep = defaultSleep,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  setFrame(channels: Uint8Array): void {
    this.packet.fill(0, 1);
    this.packet.set(channels.subarray(0, DMX_CHANNELS), 1);
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  /** One packet per round: break, mark (the time until the write starts), data, then the line time. */
  private async run(): Promise<void> {
    const setSignals = this.connection.setSignals?.bind(this.connection);
    try {
      if (!setSignals) throw new Error('This app version cannot send a serial break (needed for Open DMX)');
      while (this.running) {
        // RTS stays released: on the Open DMX USB it switches the RS-485 driver to transmit.
        await setSignals({ break: true, requestToSend: false });
        await this.sleep(OPEN_DMX_BREAK_MS);
        await setSignals({ break: false, requestToSend: false });
        await this.connection.write(this.packet.slice());
        this.framesSent++;
        await this.sleep(OPEN_DMX_FRAME_MS);
      }
    }
    catch (e) {
      if (this.running) {
        this.running = false;
        this.onError(e as Error);
      }
    }
  }
}
