/**
 * ESP strip node sink driver (`ws-frames`, `encoding: 'esp-pixels'`,
 * ADR 0005 D5): on the worker-owned socket of the node's URL it sends the
 * slot layout (`TYPE_STRIP_SLOTS`) whenever the slot list changes or the
 * socket becomes ready, then per rendered frame one `TYPE_PIXEL_FRAME` per
 * slot (slot index = array index) — what `WsStripConnector.onEngineState`
 * sends on the legacy path.
 *
 * One node per URL: with several sinks on the same URL the last one wins.
 * A frame is all-or-nothing per send attempt: if the socket is busy before
 * the first slot, the whole frame is dropped.
 */
import type { WsFramesSinkSpec } from '@pixelmapper/extension-api';
import type { SinkAssignment } from '../engine-host';
import type { SinkDriver, SinkDriverContext } from './sink-runtime';
import type { RelaySocket } from './relay-socket';
import { pixelFrame, stripSlots } from './esp-encoding';

export class WsFramesDriver implements SinkDriver {
  private sink: { connectorId: string; spec: WsFramesSinkSpec } | null = null;
  private socket: RelaySocket | null = null;
  /** Layout key last sent on the current socket ('' = must send). */
  private sentLayout = '';
  private wasReady = false;

  constructor(private readonly ctx: SinkDriverContext) {}

  setSinks(sinks: readonly SinkAssignment[]): void {
    const last = [...sinks].reverse().find(s => s.spec.kind === 'ws-frames');
    this.sink = last ? { connectorId: last.connectorId, spec: last.spec as WsFramesSinkSpec } : null;
  }

  setSocket(socket: RelaySocket | null): void {
    const ready = !!socket?.ready;
    // New socket or (re)ready: the node needs the layout again.
    if (socket !== this.socket || (ready && !this.wasReady)) this.sentLayout = '';
    this.socket = socket;
    this.wasReady = ready;
  }

  frame(dmx: Uint8Array, now: number): void {
    const sink = this.sink;
    if (!sink) return;
    const socket = this.socket;
    if (!socket || !socket.ready) return this.ctx.dropped(sink.connectorId);
    const { slots } = sink.spec;
    if (slots.length === 0) return;
    const layoutKey = JSON.stringify(slots.map(s => s.layout));
    if (layoutKey !== this.sentLayout) {
      const r = socket.sendFrame(stripSlots(slots.map(s => s.layout)));
      if (r !== 'sent') return this.ctx.dropped(sink.connectorId);
      this.sentLayout = layoutKey;
    }
    for (let i = 0; i < slots.length; i++) {
      const { start, count } = slots[i]!;
      // Same bytes as the legacy path (cut at the end of the rendered frame).
      const r = socket.sendFrame(pixelFrame(i, dmx.subarray(start, start + count)));
      if (r !== 'sent') {
        // Remaining slots follow with the next frame.
        if (i === 0) return this.ctx.dropped(sink.connectorId);
        break;
      }
    }
    this.ctx.sent(sink.connectorId, now);
  }

  dispose(): void {
    this.sink = null;
    this.socket = null;
  }
}
