/**
 * Outputs of the two interface types: the Pro's latest-wins messages and the
 * Open DMX packet sequence (break, mark, start code + 512 slots).
 */
import { describe, expect, it, vi } from 'vitest';
import { EnttecProOutput, OPEN_DMX_BREAK_MS, OPEN_DMX_FRAME_MS, OpenDmxOutput } from './dmx-usb-output';
import { fakeSerial } from './testing/fake-serial';

/** Lets pending promise callbacks run. */
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('EnttecProOutput', () => {
  it('writes one message per frame and keeps only the newest frame during a write', async () => {
    let release: () => void = () => {};
    const written: number[][] = [];
    const connection = {
      write: vi.fn(async (data: Uint8Array) => {
        written.push([...data]);
        if (written.length === 1) await new Promise<void>((r) => { release = r; });
      }),
      close: async () => {},
    };
    const out = new EnttecProOutput(connection, () => {});
    out.start();
    out.setFrame(Uint8Array.of(1));
    out.setFrame(Uint8Array.of(2));
    out.setFrame(Uint8Array.of(3));
    await flush();
    expect(written).toHaveLength(1);
    release();
    await flush();
    // Frame 2 was replaced by frame 3 while the first write was in progress.
    expect(written.map(w => w[5])).toEqual([1, 3]);
    await out.stop();
    out.setFrame(Uint8Array.of(4));
    expect(written).toHaveLength(2);
  });

  it('reports a failed write once', async () => {
    const serial = fakeSerial();
    serial.state.failWrites = true;
    const onError = vi.fn();
    const out = new EnttecProOutput(serial.connection, onError);
    out.start();
    out.setFrame(Uint8Array.of(1));
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('OpenDmxOutput', () => {
  it('sends break, mark and the packet, then waits for the line', async () => {
    const serial = fakeSerial();
    const sleeps: number[] = [];
    const out = new OpenDmxOutput(serial.connection, () => {}, async (ms) => {
      sleeps.push(ms);
      // Stop after the first packet's line time.
      if (ms === OPEN_DMX_FRAME_MS) void out.stop();
    });
    out.setFrame(Uint8Array.of(10, 20, 30));
    out.start();
    await out.stop();
    expect(serial.actions.map(a => a.kind)).toEqual(['signals', 'signals', 'write']);
    expect(serial.actions[0]).toEqual({ kind: 'signals', signals: { break: true, requestToSend: false } });
    expect(serial.actions[1]).toEqual({ kind: 'signals', signals: { break: false, requestToSend: false } });
    const packet = serial.writes()[0]!;
    expect(packet.length).toBe(513);
    expect(packet.slice(0, 5)).toEqual([0, 10, 20, 30, 0]);
    expect(sleeps).toEqual([OPEN_DMX_BREAK_MS, OPEN_DMX_FRAME_MS]);
    expect(out.framesSent).toBe(1);
  });

  it('repeats the newest frame and clears channels a shorter frame leaves out', async () => {
    const serial = fakeSerial();
    let rounds = 0;
    let stopped: Promise<void> | null = null;
    const done = new Promise<void>((resolve) => {
      const out = new OpenDmxOutput(serial.connection, () => {}, async (ms) => {
        if (ms !== OPEN_DMX_FRAME_MS) return;
        rounds++;
        if (rounds === 1) out.setFrame(Uint8Array.of(7));
        if (rounds === 3) {
          stopped = out.stop();
          resolve();
        }
      });
      out.setFrame(Uint8Array.of(1, 2));
      out.start();
    });
    await done;
    await stopped;
    expect(serial.writes().map(w => w.slice(0, 3))).toEqual([[0, 1, 2], [0, 7, 0], [0, 7, 0]]);
  });

  it('reports a port without break support and a failed write', async () => {
    const noSignals = vi.fn();
    const a = new OpenDmxOutput(fakeSerial({ withoutSignals: true }).connection, noSignals, async () => {});
    a.start();
    await a.stop();
    expect(noSignals.mock.calls[0]![0].message).toMatch(/serial break/);

    const serial = fakeSerial();
    serial.state.failWrites = true;
    const failed = vi.fn();
    const b = new OpenDmxOutput(serial.connection, failed, async () => {});
    b.start();
    await flush();
    expect(failed).toHaveBeenCalledTimes(1);
  });
});
