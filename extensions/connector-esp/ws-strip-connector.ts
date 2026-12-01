/**
 * ESP32-S3 LED strip node over WebSocket. One instance per device; slots
 * bind NeoPixel strip fixtures to GPIO pins. Since plan P6.2 the node only
 * receives rendered pixel bytes: a strip-slots layout packet when the slot
 * setup changes and one pixel frame per slot per frame (the strip's
 * channels are contiguous R,G,B(,W) per logical pixel).
 *
 * Output paths (ADR 0005 D5, `node-socket.ts`):
 * - **relayed** (web app): the engine worker owns the node's WebSocket
 *   (`sinkSockets`, API 1.10). The connector sends the version request
 *   through it, marks it ready and describes its slots as a `ws-frames`
 *   sink (`outputSink`); the worker sends layout + pixel frames.
 * - **direct** (native desktop host, no host): the connector's own WebSocket and
 *   the legacy `onEngineState` path.
 */
import { ref } from 'vue';
import { ConnectorBase, getFixture, type ConnectorEngineState, type ConnectorStatus, type FixtureId, type WsFramesSinkSpec } from '@pixelmapper/extension-api';
import { pixelFrame, pixelFrameProblem, stripSlots, versionRequest, type StripSlotPayload } from './protocol';
import { stripOf } from './strip-view';
import { hostSinkSocketOpener, openNodeSocket, type NodeSocket, type SinkSocketOpener } from './node-socket';

/** A strip bound to a GPIO pin of the node. */
export interface FixtureSlot {
  fixtureId: FixtureId;
  pin: number | null;
  /** Start LED on a shared data line (not on the wire yet). */
  ledOffset?: number;
}

const CONNECT_TIMEOUT_MS = 5000;
const RETRY_INTERVAL_MS = 2000;
/** Frames between re-reading the bound fixtures (addresses, strip config), direct mode. */
const LAYOUT_REFRESH_FRAMES = 30;
/** Interval of re-reading the bound fixtures in relayed mode (no `onEngineState` there). */
export const LAYOUT_REFRESH_MS = 500;

/** Resolved slot for sending. */
interface ResolvedSlot {
  start: number;
  count: number;
  payload: StripSlotPayload;
}

export class WsStripConnector extends ConnectorBase {
  readonly meta = { type: 'websocket', label: 'WebSocket LED strip (ESP32-S3)', icon: 'wifi' };

  url = ref('');
  fixtureSlots = ref<FixtureSlot[]>([]);
  firmwareVersion = ref<string | null>(null);
  /** Data pin reported by the device (fallback for a single slot). */
  devicePin = ref<number | null>(null);

  private socket: NodeSocket | null = null;
  /** URL the current socket was opened with (the sink's URL must match it). */
  private socketUrl = '';
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private connectWatchdog: ReturnType<typeof setTimeout> | null = null;
  /** Slot refresh while relayed (the host runs the sink, `onEngineState` is not called). */
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private frame = 0;
  private resolved: ResolvedSlot[] = [];
  private sentSlots = '';
  /** Slot list last reported through `outputSink` (a change bumps `sinkRevision`). */
  private sinkSlotsKey = '';

  /** @param openSinkSocket host-owned socket opener (tests inject one; null result = direct mode) */
  constructor(id: string, private readonly openSinkSocket: SinkSocketOpener = hostSinkSocketOpener) {
    super(id);
  }

  /** True while connected through a host-owned socket (the host sends the frames). */
  get relayed(): boolean {
    return this.status.value === 'connected' && !!this.socket?.relayed;
  }

  /** Connects (idempotent; also used by the retry loop). */
  async connect(): Promise<void> {
    this.clearTimers();
    this.teardownSocket();
    if (!this.url.value) return this.failTo('error', 'WebSocket URL missing');
    if (!this.fixtureSlots.value.some(s => s.fixtureId)) return this.failTo('error', 'No strip fixture assigned');
    this.status.value = 'connecting';
    this.errorMessage.value = null;
    this.resetCaches();
    const url = this.url.value;
    try {
      this.socket = openNodeSocket(url, {
        onOpen: () => this.handleOpen(),
        onText: text => this.handleText(text),
        onClose: () => { this.teardownSocket(); this.pushLog('[ws] closed'); this.scheduleNextStep(); },
        onError: () => { this.pushLog('[ws] error'); this.errorMessage.value = 'WebSocket error'; this.teardownSocket(); this.scheduleNextStep(); },
      }, this.openSinkSocket);
    }
    catch (e) {
      return this.handleFailure(e as Error);
    }
    this.socketUrl = url;
    this.connectWatchdog = setTimeout(() => {
      if (this.status.value === 'connecting') this.handleFailure(new Error('Connect timeout'));
    }, CONNECT_TIMEOUT_MS);
  }

  /** Disconnects and stops retrying. */
  async disconnect(): Promise<void> {
    this.autoReconnect.value = false;
    this.clearTimers();
    this.teardownSocket();
    this.status.value = 'disconnected';
    this.errorMessage.value = null;
  }

  override canAutoConnect(): boolean {
    return !!this.url.value && this.fixtureSlots.value.some(s => s.fixtureId);
  }

  /** Sends the slot layout (on change) and one pixel frame per slot. */
  override onEngineState(state: ConnectorEngineState): void {
    // Relayed: the engine host sends the frames (this is only called until it took over).
    if (this.status.value !== 'connected' || !this.socket || this.socket.relayed) return;
    if (this.frame++ % LAYOUT_REFRESH_FRAMES === 0) this.resolveSlots();
    if (this.resolved.length === 0) return;
    const key = JSON.stringify(this.resolved.map(r => r.payload));
    if (key !== this.sentSlots) {
      this.send(stripSlots(this.resolved.map(r => r.payload)));
      this.sentSlots = key;
      this.pushLog(`[sync] strip-slots (${this.resolved.length})`);
    }
    this.resolved.forEach((r, i) => {
      const bytes = state.dmxBuffer.subarray(r.start, r.start + r.count);
      // Slots the firmware format cannot carry are skipped (logged once), never wrapped.
      const problem = pixelFrameProblem(i, bytes.length);
      if (problem) return this.logOnce(problem);
      this.send(pixelFrame(i, bytes));
    });
  }

  /** Slot problems already logged. */
  private readonly loggedProblems = new Set<string>();

  /** Logs `text` once per connector instance. */
  private logOnce(text: string): void {
    if (this.loggedProblems.has(text)) return;
    this.loggedProblems.add(text);
    this.pushLog(`[sync] ${text}`);
  }

  /**
   * Output sink (ADR 0005 D2): the resolved strip slots as pixel frames to
   * the node's URL, like `onEngineState`. Only while connected through a
   * host-owned socket (the sink sends into it); null otherwise, which keeps
   * the direct mode on the legacy path.
   */
  override outputSink(): WsFramesSinkSpec | null {
    if (!this.relayed) return null;
    // Before the first refresh resolved them, compute the slots without side effects.
    const slots = this.resolved.length > 0 ? this.resolved : this.computeSlots(false);
    return {
      kind: 'ws-frames',
      url: this.socketUrl,
      encoding: 'esp-pixels',
      slots: slots.map(r => ({ start: r.start, count: r.count, layout: { ...r.payload } })),
    };
  }

  /** Total logical pixels over all slots (RAM guide for the node). */
  logicalPixels(): number {
    return this.fixtureSlots.value.reduce((sum, s) => {
      const strip = s.fixtureId ? stripOf(getFixture(s.fixtureId)) : null;
      return sum + (strip ? Math.max(1, Math.ceil(strip.ledCount / Math.max(1, strip.groupSize))) : 0);
    }, 0);
  }

  override getConfig(): Record<string, unknown> {
    return { ...super.getConfig(), url: this.url.value, fixtureSlots: this.fixtureSlots.value.map(s => ({ ...s })), devicePin: this.devicePin.value };
  }

  override applyConfig(config: Record<string, unknown>): void {
    super.applyConfig(config);
    if (typeof config.url === 'string') this.url.value = config.url;
    if ('devicePin' in config) this.devicePin.value = config.devicePin != null ? Number(config.devicePin) : null;
    if (Array.isArray(config.fixtureSlots)) {
      this.fixtureSlots.value = (config.fixtureSlots as FixtureSlot[]).map(s => ({ fixtureId: s.fixtureId, pin: s.pin ?? null, ledOffset: s.ledOffset ?? 0 }));
      this.resetCaches();
    }
  }

  /** Restores an instance from a stored config. */
  static fromConfig(id: string, config: Record<string, unknown>, openSinkSocket?: SinkSocketOpener): WsStripConnector {
    const c = new WsStripConnector(id, openSinkSocket);
    c.applyConfig(config);
    return c;
  }

  // ── Internals ──────────────────────────────────

  /**
   * The socket opened: request the version (through the relay in relayed
   * mode), then let the host's sink frames flow and keep the slots fresh.
   */
  private handleOpen(): void {
    const socket = this.socket;
    if (!socket) return;
    this.clearConnectWatchdog();
    this.status.value = 'connected';
    this.autoReconnect.value = true;
    this.bumpSinkRevision();
    this.pushLog(`[ws] connected${socket.relayed ? ' (engine worker)' : ''} — requesting version`);
    this.send(versionRequest());
    if (!socket.relayed) return;
    this.resolveSlots(true);
    socket.setReady(true);
    this.refreshTimer = setInterval(() => this.resolveSlots(false), LAYOUT_REFRESH_MS);
  }

  /**
   * Resolves slots to DMX ranges and layout payloads. Pins: a slot without
   * a pin falls back to the device pin only for the first slot; two slots
   * may not share a pin (the firmware can't tell them apart yet).
   */
  private resolveSlots(logSkipped = this.frame <= 1): void {
    this.resolved = this.computeSlots(logSkipped);
    const key = JSON.stringify(this.resolved);
    if (key !== this.sinkSlotsKey) {
      this.sinkSlotsKey = key;
      this.bumpSinkRevision();
    }
  }

  /** The slots as DMX ranges + layouts (no side effects except optional skip logs). */
  private computeSlots(logSkipped: boolean): ResolvedSlot[] {
    const seen = new Set<number>();
    const resolved: ResolvedSlot[] = [];
    this.fixtureSlots.value.forEach((slot, index) => {
      const f = slot.fixtureId ? getFixture(slot.fixtureId) : undefined;
      const strip = stripOf(f);
      if (!f || !strip) return;
      const pin = slot.pin ?? (index === 0 ? this.devicePin.value : null);
      if (pin == null || seen.has(pin)) {
        if (logSkipped) this.pushLog(`[sync] strip ${index + 1} skipped — ${pin == null ? 'no GPIO pin' : `GPIO ${pin} already used`}`);
        return;
      }
      seen.add(pin);
      resolved.push({
        start: f.startAddress - 1,
        count: f.channels.length,
        payload: { pin, chipType: strip.chipType, ledCount: strip.ledCount, groupSize: strip.groupSize, ledsPerMeter: strip.ledsPerMeter },
      });
    });
    return resolved;
  }

  private resetCaches(): void {
    this.frame = 0;
    this.resolved = [];
    this.sentSlots = '';
    this.sinkSlotsKey = '';
    this.bumpSinkRevision();
    this.firmwareVersion.value = null;
  }

  private send(packet: Uint8Array): void {
    if (!this.socket?.isOpen) return;
    try {
      this.socket.send(packet);
    }
    catch (e) {
      this.pushLog(`[ws] send failed: ${(e as Error).message ?? e}`);
    }
  }

  /** Log lines of the node; picks up `[version] x.y.z` and `pin=N`. */
  private handleText(text: string): void {
    for (const raw of text.split('\n')) {
      const line = raw.trimEnd();
      if (!line) continue;
      const v = /^\[version\]\s+([\w.-]+)$/.exec(line);
      if (v) this.firmwareVersion.value = v[1]!.trim();
      const p = /\bpin=(\d+)/.exec(line);
      if (p) this.devicePin.value = Number(p[1]);
      this.pushLog(line);
    }
  }

  private handleFailure(e: Error): void {
    this.pushLog(`[ws] connect failed: ${e.message}`);
    this.errorMessage.value = e.message;
    this.teardownSocket();
    this.scheduleNextStep();
  }

  /** Retries when armed, else settles in error/disconnected. */
  private scheduleNextStep(): void {
    this.clearConnectWatchdog();
    if (this.autoReconnect.value) {
      this.status.value = 'connecting';
      this.retryTimer = setTimeout(() => this.connect(), RETRY_INTERVAL_MS);
      this.pushLog(`[ws] retry in ${RETRY_INTERVAL_MS}ms`);
    }
    else {
      this.status.value = this.errorMessage.value ? 'error' : 'disconnected';
    }
  }

  private teardownSocket(): void {
    this.clearRefreshTimer();
    if (!this.socket) return;
    this.bumpSinkRevision();
    try {
      this.socket.close();
    }
    catch { /* already closed */ }
    this.socket = null;
  }

  private clearTimers(): void {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.clearConnectWatchdog();
    this.clearRefreshTimer();
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null; }
  }

  private clearConnectWatchdog(): void {
    if (this.connectWatchdog) { clearTimeout(this.connectWatchdog); this.connectWatchdog = null; }
  }

  private failTo(status: ConnectorStatus, msg: string): void {
    this.status.value = status;
    this.errorMessage.value = msg;
  }
}
