/**
 * Art-Net sink driver (ADR 0005 D5): every rendered frame becomes ONE
 * binary frame set (bridge contract §7) on the worker-owned bridge socket,
 * carrying the routed universes of all `artnet` sinks of that bridge URL.
 *
 * Route table: this driver owns the connection's `dmxRoutes` table (§6).
 * Targets of all sinks get stable route ids; the table is sent again
 * before the next frame set whenever it changed or the socket became ready
 * (new connection). The bridge applies a `dmxRoutes` command to every
 * binary message received after it, and since both travel through the same
 * socket the order holds. The main-thread `WsBridgeBackend` sends no
 * routes or frame sets on a relayed connection.
 *
 * The worker's commands use ids from `WORKER_ID_BASE` up (the backend
 * counts from 1, contract §2); their results/errors are intercepted and
 * never reach the backend. A rejected table becomes a non-fatal
 * `sink.error` of every connector on that bridge.
 *
 * Invalid targets (Port-Address out of range, no node id, not IPv4,
 * broadcast) never enter the table: the bridge rejects a table with one
 * bad route as a whole. The bridge limits the rate per node (RefreshRate,
 * keepalive), so the driver sends every frame.
 */
import type { ArtNetSinkSpec, ArtNetSinkTarget } from '@pixelmapper/extension-api';
import type { SinkAssignment } from '../engine-host';
import type { SinkDriver, SinkDriverContext } from './sink-runtime';
import type { RelaySocket } from './relay-socket';
import { encodeFrameSet, type FrameSetEntry } from './frame-set';

/** First command id of the worker (upper half of uint32; the backend counts from 1). */
export const WORKER_ID_BASE = 0x80000000;

/** Highest route id of the contract. */
const MAX_ROUTE = 0xffff;

/** Interface of the bridge host (from `hello` / `bridgeStatus`), for the broadcast check. */
interface NetInterface {
  ip: string;
  mask: string;
}

/** One route of the table. */
interface Route {
  id: number;
  target: ArtNetSinkTarget;
}

/** Route of one sink output: which universe goes to which route id. */
interface Output {
  connectorId: string;
  universe: number;
  route: number;
}

/** Map key of a target. */
function targetKey(t: ArtNetSinkTarget): string {
  return 'nodeId' in t ? `n|${t.nodeId}|${t.portAddress}` : `i|${t.ip}|${t.portAddress}`;
}

/** Dotted IPv4 → number, or null. */
function ipv4(text: string): number | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    n = n * 256 + Number(part);
  }
  return n;
}

/** True for 255.255.255.255 or the directed broadcast of one of `interfaces`. */
function isBroadcastIp(ip: string, interfaces: readonly NetInterface[]): boolean {
  const n = ipv4(ip);
  if (n === 0xffffffff) return true;
  if (n === null) return false;
  return interfaces.some((i) => {
    const addr = ipv4(i.ip);
    const mask = ipv4(i.mask);
    if (addr === null || mask === null || mask === 0xffffffff) return false;
    return ((addr & mask) | (~mask >>> 0)) >>> 0 === n;
  });
}

/** Why the bridge would reject a target (as `dmxTargetProblem` of the connector), or null. */
export function targetProblem(t: ArtNetSinkTarget, interfaces: readonly NetInterface[]): string | null {
  if (!Number.isInteger(t.portAddress) || t.portAddress < 0 || t.portAddress > 0x7fff) return `Port-Address ${t.portAddress} is out of range (0–32767)`;
  if ('nodeId' in t) return t.nodeId ? null : 'DMX target without a node id';
  if (ipv4(t.ip) === null) return `"${t.ip}" is not an IPv4 address`;
  if (isBroadcastIp(t.ip, interfaces)) return `${t.ip} is a broadcast address — Art-Net 4 sends DMX unicast only`;
  return null;
}

export class ArtNetDriver implements SinkDriver {
  private sinks: { connectorId: string; spec: ArtNetSinkSpec }[] = [];
  /** Stable route ids by target key. */
  private routes = new Map<string, Route>();
  private outputs: Output[] = [];
  private sync = true;
  /** True when the table has to be sent before the next frame set. */
  private dirty = true;
  private socket: RelaySocket | null = null;
  private wasReady = false;
  private nextId = WORKER_ID_BASE;
  /** Open `dmxRoutes` commands of the worker. */
  private pending = new Set<number>();
  private interfaces: NetInterface[] = [];
  /** Targets already reported as refused (per connector + target, once). */
  private refused = new Set<string>();
  private readonly intercept = (text: string) => this.onText(text);

  constructor(private readonly ctx: SinkDriverContext) {}

  setSinks(sinks: readonly SinkAssignment[]): void {
    this.sinks = sinks.filter((s): s is { connectorId: string; spec: ArtNetSinkSpec } => s.spec.kind === 'artnet');
    this.sync = this.sinks.some(s => s.spec.sync);
    this.rebuild();
  }

  setSocket(socket: RelaySocket | null): void {
    if (socket !== this.socket) {
      this.socket?.interceptors.delete(this.intercept);
      this.socket = socket;
      socket?.interceptors.add(this.intercept);
      this.pending.clear();
      this.wasReady = false;
    }
    const ready = !!socket?.ready;
    // A (re)opened connection starts without routes.
    if (ready && !this.wasReady) this.dirty = true;
    this.wasReady = ready;
  }

  frame(dmx: Uint8Array, now: number): void {
    if (this.sinks.length === 0) return;
    const socket = this.socket;
    if (!socket || !socket.ready) return this.dropAll();
    if (this.dirty) {
      if (!this.sendRoutes(socket)) return this.dropAll();
    }
    if (this.outputs.length === 0) return;
    const entries: FrameSetEntry[] = [];
    const seen = new Set<number>();
    const universes = dmx.length / 512;
    for (const o of this.outputs) {
      if (seen.has(o.route) || o.universe < 1 || o.universe > universes) continue;
      seen.add(o.route);
      const offset = (o.universe - 1) * 512;
      entries.push({ route: o.route, data: dmx.subarray(offset, offset + 512) });
    }
    if (entries.length === 0) return;
    const result = socket.sendFrame(encodeFrameSet(entries, this.sync));
    for (const s of this.sinks) {
      if (result === 'sent') this.ctx.sent(s.connectorId, now);
      else this.ctx.dropped(s.connectorId);
    }
  }

  /**
   * Last sink of this bridge removed. The relay socket stays open for the
   * connector's control traffic, and the bridge would keep refreshing the
   * last data of every route (1 s keepalive) next to a legacy sender taking
   * over — so the worker's table is emptied first (hand-over, ADR 0005 P7).
   */
  dispose(): void {
    const socket = this.socket;
    if (socket?.ready && this.routes.size > 0) {
      this.routes.clear();
      this.sendRoutes(socket);
    }
    socket?.interceptors.delete(this.intercept);
    this.socket = null;
    this.sinks = [];
  }

  // ── Routes ───────────────────────────────────

  /** Rebuilds outputs and the route table from the sinks; marks the table dirty when it changed. */
  private rebuild(): void {
    const next = new Map<string, Route>();
    const outputs: Output[] = [];
    const used = new Set<number>();
    for (const r of this.routes.values()) used.add(r.id);
    for (const s of this.sinks) {
      for (const { universe, target } of s.spec.routes) {
        const key = targetKey(target);
        let route = next.get(key);
        if (!route) {
          const problem = targetProblem(target, this.interfaces);
          if (problem) {
            this.reportRefused(s.connectorId, key, problem);
            continue;
          }
          route = this.routes.get(key) ?? { id: this.allocate(used), target: { ...target } };
          if (route.id < 1) continue; // table full
          next.set(key, route);
        }
        outputs.push({ connectorId: s.connectorId, universe, route: route.id });
      }
    }
    const changed = next.size !== this.routes.size || [...next].some(([k, r]) => this.routes.get(k)?.id !== r.id);
    this.routes = next;
    this.outputs = outputs;
    if (changed) this.dirty = true;
  }

  /** Next free route id (not in `used`), or 0 when all are taken. */
  private allocate(used: Set<number>): number {
    for (let id = 1; id <= MAX_ROUTE; id++) {
      if (!used.has(id)) {
        used.add(id);
        return id;
      }
    }
    return 0;
  }

  /** Sends the table as a worker command; false when the socket refused it. */
  private sendRoutes(socket: RelaySocket): boolean {
    const id = this.nextId;
    this.nextId = this.nextId >= 0xffffffff ? WORKER_ID_BASE : this.nextId + 1;
    const routes = [...this.routes.values()].map(({ id: route, target }) => ({ route, ...target }));
    if (!socket.sendText(JSON.stringify({ type: 'dmxRoutes', id, routes }))) return false;
    this.pending.add(id);
    this.dirty = false;
    return true;
  }

  /** Bridge text: results of the worker's commands are consumed; interfaces are noted. */
  private onText(text: string): boolean {
    const mayCarryInterfaces = text.includes('"interfaces"');
    if (this.pending.size === 0 && !mayCarryInterfaces) return false;
    let msg: { type?: string; id?: number | null; message?: string; code?: string; interfaces?: NetInterface[] };
    try {
      msg = JSON.parse(text);
    }
    catch {
      return false;
    }
    if (mayCarryInterfaces && Array.isArray(msg.interfaces) && (msg.type === 'hello' || msg.type === 'bridgeStatus')) {
      this.interfaces = msg.interfaces;
      this.rebuild();
    }
    if (typeof msg.id !== 'number' || !this.pending.has(msg.id)) return false;
    this.pending.delete(msg.id);
    if (msg.type === 'error') {
      for (const s of this.sinks) this.ctx.error(s.connectorId, `DMX routes rejected: ${msg.message ?? msg.code ?? 'error'}`, false);
    }
    return true;
  }

  /** Reports a refused target once per connector and target. */
  private reportRefused(connectorId: string, key: string, problem: string): void {
    const k = `${connectorId}|${key}`;
    if (this.refused.has(k)) return;
    this.refused.add(k);
    this.ctx.error(connectorId, `DMX not sent: ${problem}`, false);
  }

  private dropAll(): void {
    for (const s of this.sinks) this.ctx.dropped(s.connectorId);
  }
}
