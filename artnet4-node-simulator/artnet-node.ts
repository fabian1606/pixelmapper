/**
 * The simulated Art-Net 4 node: one DMX/RDM output port on a UDP socket.
 *
 * It answers ArtPoll, stores ArtDmx of its Port-Address, keeps the TOD of the
 * connected devices (sent on ArtTodRequest/ArtTodControl and, unsolicited,
 * to every requester when it changes) and relays ArtRdm to the devices.
 *
 * On the dev machine it listens on 127.0.0.1:6455 next to the bridge (which
 * then polls `--broadcast 127.0.0.1:6455`); the bridge addresses the node by
 * the source address of its ArtPollReply, so unicast reaches it too.
 */
import {
  OP, ATC_FLUSH, opCode, encodePollReply, decodeDmx, decodeTodRequest, decodeTodControl,
  encodeTodData, decodeRdm, encodeRdm,
} from './artnet-packets';
import { addressedTo, handleRdm, parseRdm } from './rdm-responder';
import type { SimDevice } from './rig';

// ── Types ──────────────────────────────────────────────────────────────────

/** Options of the node. */
export interface NodeOptions {
  host: string;
  port: number;
  portAddress: number;
  devices: SimDevice[];
  /** Called when the DMX buffer changed. */
  onDmx: () => void;
  /** Called when device state changed through RDM. */
  onDevicesChanged: () => void;
}

/** Remote `host:port` of a controller. */
interface Peer {
  address: string;
  port: number;
}

/** Bun's unconnected UDP socket. */
type UdpSocket = Bun.udp.Socket<'uint8array'>;

/** How long after the last ArtDmx the output still counts as active. */
const OUTPUT_ACTIVE_MS = 3_000;

// ── Node ───────────────────────────────────────────────────────────────────

/** A running simulated node. */
export class SimNode {
  /** Current DMX values of the output universe (slot 1 = index 0). */
  readonly dmx = new Uint8Array(512);
  private socket: UdpSocket | null = null;
  private replyCount = 0;
  private lastDmxAt = 0;
  /** Controllers that asked for the TOD; they get unsolicited ArtTodData. */
  private readonly todSubscribers = new Map<string, Peer>();
  /** Packet counters for the UI. */
  readonly stats = { polls: 0, dmx: 0, rdm: 0, tod: 0 };

  constructor(private readonly opts: NodeOptions) {}

  /** Binds the socket. */
  async start(): Promise<void> {
    this.socket = await Bun.udpSocket({
      hostname: this.opts.host,
      port: this.opts.port,
      binaryType: 'uint8array',
      socket: {
        data: (_socket, buf, port, address) => this.receive(buf, { address, port }),
      },
    });
  }

  /** Closes the socket. */
  stop(): void {
    this.socket?.close();
    this.socket = null;
  }

  /** Sends the TOD to every subscriber (call after a device was (un)plugged). */
  announceTod(): void {
    for (const peer of this.todSubscribers.values()) this.sendTod(peer);
  }

  // ── Receive ──────────────────────────────────────────────────────────────

  /** Dispatches one datagram by OpCode. */
  private receive(buf: Uint8Array, peer: Peer): void {
    switch (opCode(buf)) {
      case OP.POLL:
      case OP.ADDRESS: // configuration is not simulated; answer with the unchanged state
        this.stats.polls++;
        this.send(this.pollReply(), peer);
        break;
      case OP.DMX: {
        const dmx = decodeDmx(buf);
        if (!dmx || dmx.portAddress !== this.opts.portAddress) return;
        this.stats.dmx++;
        this.lastDmxAt = Date.now();
        this.dmx.set(dmx.data);
        this.opts.onDmx();
        break;
      }
      case OP.TOD_REQUEST:
        if (!decodeTodRequest(buf).includes(this.opts.portAddress)) return;
        this.subscribe(peer);
        this.sendTod(peer);
        break;
      case OP.TOD_CONTROL: {
        const ctl = decodeTodControl(buf);
        if (!ctl || ctl.portAddress !== this.opts.portAddress) return;
        // AtcFlush = "full discovery": the simulated discovery is instant.
        if (ctl.command === ATC_FLUSH) console.log('[sim] TOD flush: discovery done');
        this.subscribe(peer);
        this.sendTod(peer);
        break;
      }
      case OP.RDM:
        this.handleArtRdm(buf, peer);
        break;
      default:
        break; // ArtSync and everything else: ignored
    }
  }

  /** Relays an ArtRdm request to the addressed devices and returns their answers. */
  private handleArtRdm(buf: Uint8Array, peer: Peer): void {
    const art = decodeRdm(buf);
    if (!art || art.portAddress !== this.opts.portAddress) return;
    const req = parseRdm(art.frame);
    if (!req) return;
    this.stats.rdm++;
    let changed = false;
    for (const device of this.opts.devices) {
      if (!device.connected || !addressedTo(device, req)) continue;
      const result = handleRdm(device, req);
      changed ||= result.changed;
      if (result.response) this.send(encodeRdm(this.opts.portAddress, result.response), peer);
    }
    if (changed) this.opts.onDevicesChanged();
  }

  // ── Send ─────────────────────────────────────────────────────────────────

  /** Remembers a TOD requester. */
  private subscribe(peer: Peer): void {
    this.todSubscribers.set(`${peer.address}:${peer.port}`, peer);
  }

  /** Sends the TOD of the connected devices. */
  private sendTod(peer: Peer): void {
    this.stats.tod++;
    const uids = this.opts.devices
      .filter(d => d.connected)
      .map(d => [d.manufacturerId, d.deviceId] as [number, number]);
    for (const packet of encodeTodData(this.opts.portAddress, uids)) this.send(packet, peer);
  }

  /** ArtPollReply with the current state. */
  private pollReply(): Uint8Array {
    const ip = this.opts.host === '0.0.0.0' ? '127.0.0.1' : this.opts.host;
    return encodePollReply({
      ip: ip.split('.').map(Number) as [number, number, number, number],
      mac: [0x02, 0x50, 0x4d, 0x53, 0x49, 0x4d], // locally administered "PMSIM"
      shortName: 'PM Simulator',
      longName: 'Pixelmapper Art-Net 4 simulator (dev)',
      portAddress: this.opts.portAddress,
      outputActive: Date.now() - this.lastDmxAt < OUTPUT_ACTIVE_MS,
      replyCount: this.replyCount++,
    });
  }

  /** Sends a datagram, logging (not throwing) on failure. */
  private send(packet: Uint8Array, peer: Peer): void {
    try {
      this.socket?.send(packet, peer.port, peer.address);
    } catch (error) {
      console.warn('[sim] send failed', error);
    }
  }
}
