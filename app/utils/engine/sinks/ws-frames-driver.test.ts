/**
 * ESP strip node sink driver (`ws-frames`): the slot layout once per
 * socket / ready phase and on layout changes, one pixel frame per slot per
 * rendered frame, drops counted while the socket is missing, not ready or
 * backpressured.
 */
// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
import type { WsFramesSinkSpec } from '@pixelmapper/extension-api';
import type { SinkAssignment } from '../engine-host';
import type { FrameSendResult, RelaySocket } from './relay-socket';
import type { SinkDriverContext } from './sink-runtime';
import { TYPE_PIXEL_FRAME, TYPE_STRIP_SLOTS, pixelFrame, stripSlots } from './esp-encoding';
import { WsFramesDriver } from './ws-frames-driver';

// ── Fakes ───────────────────────────────────────────

/** The part of `RelaySocket` the driver uses; `results` scripts the next send results. */
class FakeRelaySocket {
  ready = true;
  readonly frames: Uint8Array[] = [];
  readonly results: FrameSendResult[] = [];
  sendFrame(data: Uint8Array): FrameSendResult {
    const r = this.results.shift() ?? (this.ready ? 'sent' : 'down');
    if (r === 'sent') this.frames.push(data.slice());
    return r;
  }
  /** Packet types sent so far. */
  types(): number[] {
    return this.frames.map(f => f[2]!);
  }
}

/** Context recording what the driver reports. */
function recordingContext() {
  const log = { sent: [] as Array<[string, number]>, dropped: [] as string[], errors: [] as string[] };
  const ctx: SinkDriverContext = {
    sent: (id, now) => log.sent.push([id, now]),
    dropped: id => log.dropped.push(id),
    error: (id, message) => log.errors.push(`${id}: ${message}`),
  };
  return { ctx, log };
}

/** A two-slot sink of connector `id`. */
function sink(id = 'ws-1', pin0 = 7): SinkAssignment {
  const spec: WsFramesSinkSpec = {
    kind: 'ws-frames',
    url: 'ws://node/ws',
    encoding: 'esp-pixels',
    slots: [
      { start: 10, count: 6, layout: { pin: pin0, chipType: 'WS2812B', ledCount: 2, groupSize: 1, ledsPerMeter: 30 } },
      { start: 100, count: 3, layout: { pin: 8, chipType: 'WS2811', ledCount: 1, groupSize: 1, ledsPerMeter: 30 } },
    ],
  };
  return { connectorId: id, spec };
}

/** DMX frame with value = index & 0xff. */
const DMX = Uint8Array.from({ length: 512 }, (_, i) => i & 0xff);

let driver: WsFramesDriver;
let log: ReturnType<typeof recordingContext>['log'];
let socket: FakeRelaySocket;

beforeEach(() => {
  const rec = recordingContext();
  log = rec.log;
  driver = new WsFramesDriver(rec.ctx);
  socket = new FakeRelaySocket();
});

/** Attaches the fake socket. */
const attach = (s: FakeRelaySocket | null = socket) => driver.setSocket(s as unknown as RelaySocket | null);

// ── Tests ───────────────────────────────────────────

describe('WsFramesDriver', () => {
  it('sends the layout once, then one pixel frame per slot per frame', () => {
    driver.setSinks([sink()]);
    attach();
    driver.frame(DMX, 1);
    driver.frame(DMX, 2);
    expect(socket.types()).toEqual([TYPE_STRIP_SLOTS, TYPE_PIXEL_FRAME, TYPE_PIXEL_FRAME, TYPE_PIXEL_FRAME, TYPE_PIXEL_FRAME]);
    const { slots } = sink().spec as WsFramesSinkSpec;
    expect(socket.frames[0]).toEqual(stripSlots(slots.map(s => s.layout)));
    expect(socket.frames[1]).toEqual(pixelFrame(0, DMX.subarray(10, 16)));
    expect(socket.frames[2]).toEqual(pixelFrame(1, DMX.subarray(100, 103)));
    expect(log.sent).toEqual([['ws-1', 1], ['ws-1', 2]]);
    expect(log.dropped).toEqual([]);
  });

  it('resends the layout after the socket became ready again, and on a new socket', () => {
    driver.setSinks([sink()]);
    attach();
    driver.frame(DMX, 1);
    socket.ready = false;
    attach();
    socket.ready = true;
    attach();
    driver.frame(DMX, 2);
    expect(socket.types().filter(t => t === TYPE_STRIP_SLOTS)).toHaveLength(2);

    const next = new FakeRelaySocket();
    attach(next);
    driver.frame(DMX, 3);
    expect(next.types()).toEqual([TYPE_STRIP_SLOTS, TYPE_PIXEL_FRAME, TYPE_PIXEL_FRAME]);
  });

  it('resends the layout when the slot layouts change, not when only the DMX range moves', () => {
    driver.setSinks([sink()]);
    attach();
    driver.frame(DMX, 1);
    const moved = sink();
    (moved.spec as WsFramesSinkSpec).slots[0]!.start = 200;
    driver.setSinks([moved]);
    driver.frame(DMX, 2);
    expect(socket.types().filter(t => t === TYPE_STRIP_SLOTS)).toHaveLength(1);
    expect(socket.frames.at(-2)).toEqual(pixelFrame(0, DMX.subarray(200, 206)));

    driver.setSinks([sink('ws-1', 9)]);
    driver.frame(DMX, 3);
    expect(socket.types().filter(t => t === TYPE_STRIP_SLOTS)).toHaveLength(2);
  });

  it('counts drops without a socket or while it is not ready', () => {
    driver.setSinks([sink()]);
    driver.frame(DMX, 1);
    attach();
    socket.ready = false;
    attach();
    driver.frame(DMX, 2);
    expect(socket.frames).toEqual([]);
    expect(log.dropped).toEqual(['ws-1', 'ws-1']);
    expect(log.sent).toEqual([]);
  });

  it('drops the frame when the layout or the first slot is busy, retrying the layout next frame', () => {
    driver.setSinks([sink()]);
    attach();
    socket.results.push('busy');
    driver.frame(DMX, 1);
    expect(socket.frames).toEqual([]);
    driver.frame(DMX, 2);
    expect(socket.types()).toEqual([TYPE_STRIP_SLOTS, TYPE_PIXEL_FRAME, TYPE_PIXEL_FRAME]);

    socket.results.push('busy');
    driver.frame(DMX, 3);
    expect(log.dropped).toEqual(['ws-1', 'ws-1']);
    expect(log.sent).toEqual([['ws-1', 2]]);
  });

  it('counts a frame as sent when a later slot is busy', () => {
    driver.setSinks([sink()]);
    attach();
    driver.frame(DMX, 1);
    socket.results.push('sent', 'busy');
    driver.frame(DMX, 2);
    expect(log.sent).toEqual([['ws-1', 1], ['ws-1', 2]]);
    expect(log.dropped).toEqual([]);
  });

  it('cuts slots at the end of the rendered frame and ignores empty slot lists', () => {
    const s = sink();
    (s.spec as WsFramesSinkSpec).slots[1]!.start = 510;
    driver.setSinks([s]);
    attach();
    driver.frame(DMX, 1);
    expect(socket.frames[2]).toEqual(pixelFrame(1, DMX.subarray(510, 512)));

    const empty = sink();
    (empty.spec as WsFramesSinkSpec).slots = [];
    driver.setSinks([empty]);
    driver.frame(DMX, 2);
    expect(socket.frames).toHaveLength(3);
  });

  it('skips slots the firmware cannot address (index ≥ 255) and reports them once', () => {
    const s = sink();
    const spec = s.spec as WsFramesSinkSpec;
    spec.slots = Array.from({ length: 257 }, (_, i) => ({ start: i, count: 1, layout: { pin: 1, chipType: 'WS2812B', ledCount: 1, groupSize: 1, ledsPerMeter: 30 } }));
    driver.setSinks([s]);
    attach();
    driver.frame(DMX, 1);
    driver.frame(DMX, 2);
    // Layout once (capped at 255 slots), then 255 pixel frames per frame; slots 255/256 never wrap onto 0/1.
    expect(socket.types().filter(t => t === TYPE_PIXEL_FRAME)).toHaveLength(510);
    expect(socket.frames.filter(f => f[2] === TYPE_PIXEL_FRAME).map(f => f[5]).filter(i => i === 0)).toHaveLength(2);
    expect(log.errors).toEqual([
      'ws-1: strip slot 256 not sent: the node protocol carries at most 255 slots',
      'ws-1: strip slot 257 not sent: the node protocol carries at most 255 slots',
    ]);
  });

  it('serves the last ws-frames sink of the URL and stops after dispose', () => {
    driver.setSinks([sink('a'), sink('b')]);
    attach();
    driver.frame(DMX, 1);
    expect(log.sent).toEqual([['b', 1]]);
    driver.dispose();
    driver.frame(DMX, 2);
    expect(log.sent).toEqual([['b', 1]]);
    expect(socket.frames).toHaveLength(3);
  });
});
