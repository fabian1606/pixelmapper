/**
 * UDP relay between the bridge and the simulated node that counts ArtDmx
 * packets (the simulator has no per-packet output). The bridge is started
 * with `--broadcast 127.0.0.1:<relay>` and `--node-port <relay>`, so polls,
 * syncs and DMX all go to the relay; it forwards them to the simulator and
 * the simulator's replies back to the bridge.
 *
 * Tests only (Node APIs); never imported by extension runtime code.
 */
import { createSocket, type RemoteInfo } from 'node:dgram';

/** ArtDmx OpCode (little endian on the wire). */
const OP_DMX = 0x5000;

/** A running relay. */
export interface ArtDmxRelay {
  /** UDP port the bridge sends to. */
  port: number;
  /** Arrival times (ms, `performance.now()`) of every ArtDmx with its Port-Address. */
  readonly dmx: { at: number; portAddress: number; first: number }[];
  /** ArtDmx packets per second in `[from, to)` (ms, `performance.now()`), optionally of one Port-Address. */
  rate(from: number, to: number, portAddress?: number): number;
  close(): Promise<void>;
}

/** Starts a relay on 127.0.0.1 in front of the simulator at `simPort`. */
export function startArtDmxRelay(simPort: number): Promise<ArtDmxRelay> {
  const socket = createSocket('udp4');
  /** Where the bridge sends from (replies of the simulator go there). */
  let bridge: RemoteInfo | null = null;
  const dmx: ArtDmxRelay['dmx'] = [];
  socket.on('message', (msg, from) => {
    if (from.port === simPort) {
      if (bridge) socket.send(msg, bridge.port, bridge.address);
      return;
    }
    bridge = from;
    if (msg.length >= 18 && msg.toString('latin1', 0, 8) === 'Art-Net\0' && msg.readUInt16LE(8) === OP_DMX) {
      dmx.push({ at: performance.now(), portAddress: (msg[15]! << 8) | msg[14]!, first: msg[18] ?? 0 });
    }
    socket.send(msg, simPort, '127.0.0.1');
  });
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      resolve({
        port: socket.address().port,
        dmx,
        rate(from, to, portAddress) {
          const n = dmx.filter(d => d.at >= from && d.at < to && (portAddress === undefined || d.portAddress === portAddress)).length;
          return (n * 1000) / Math.max(1, to - from);
        },
        close: () => new Promise<void>(r => socket.close(() => r())),
      });
    });
  });
}
