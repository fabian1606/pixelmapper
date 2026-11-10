/**
 * Web engine host (ADR 0005 D4): `rs-engine-core` as WASM in a Web Worker.
 *
 * Forwards packets, tempo, clock epoch, plugin modules, sinks and canvas
 * messages to the worker and receives previews, heartbeats and events
 * (plugin, sink). The worker runs the supported output sinks itself
 * (`sinks/sink-runtime.ts`, ADR 0005 P3) and owns their WebSockets;
 * connectors reach those through relays (`openSinkSocket`).
 * Keeps the latest state of each so the watchdog (plan P3.10) can terminate
 * a hung worker, respawn it and replay everything — with non-trusted
 * plugins suspended. Relays of a terminated worker are reported closed, so
 * their connectors reconnect to the new one.
 */
import type { OutputSinkEvent, OutputSinkSpec, SinkSocket, SinkSocketHandlers } from '@pixelmapper/extension-api';
import { Watchdog } from '~/utils/plugins/watchdog';
import type { SignatureFrame } from '~/utils/extensions/live-hub';
import { ENGINE_REBUILD_HINT, type EngineFailure } from './engine-abi';
import type {
  EngineCanvasHost, EngineEvent, EngineHost, EnginePreview, FrameClock, PluginEvent, SinkAssignment,
} from './engine-host';
import { SinkSocketRelays } from './sink-socket-relay';
import { workerSupportsSink } from './sinks/support';

/** Effects packet type (= `TYPE_EFFECTS_BIN` in binary-encoder.ts; kept local to avoid importing the encoder here). */
const EFFECTS_PACKET_TYPE = 0x17;

/** Minimal listener set (subscribe → unsubscribe; a throwing listener does not stop the others). */
class Listeners<T> {
  private set = new Set<(value: T) => void>();

  add(cb: (value: T) => void): () => void {
    this.set.add(cb);
    return () => { this.set.delete(cb); };
  }

  emit(value: T): void {
    for (const cb of this.set) {
      try { cb(value); }
      catch (e) { console.error('[engine] listener failed:', e); }
    }
  }
}

/** Messages the worker posts. */
type WorkerMessage =
  | { type: 'ready' }
  | { type: 'heartbeat' }
  | { type: 'preview'; dmx: Uint8Array; elapsedMs: number; clock: FrameClock; signatures?: SignatureFrame }
  | { type: 'canvas.captured'; requestId: number; png?: ArrayBuffer; error?: string }
  | PluginEvent
  | OutputSinkEvent
  | { type: 'engine-error'; failure: EngineFailure };

export class WorkerEngineHost implements EngineHost {
  public readonly ready: Promise<void>;
  public isTrustedPlugin: (hash: string) => boolean = () => false;
  public readonly canvas: EngineCanvasHost;

  private worker: Worker | null = null;
  private readyResolve!: () => void;
  private watchdog: Watchdog | null = null;
  /** True after a fatal failure: nothing renders, the watchdog stays off. */
  private failed = false;

  private readonly previews = new Listeners<EnginePreview>();
  private readonly events = new Listeners<EngineEvent>();

  // Replay state for respawns.
  private packets = new Map<number, Uint8Array>();
  private modifiersReplay: { packet: Uint8Array; plugins: string[] } | null = null;
  private plugins = new Map<string, Uint8Array>();
  private suspended: string[] = [];
  private epoch: number | null = null;
  private bpm = 120;
  private speed = 1;
  private sinks: SinkAssignment[] = [];
  private canvasState = new Map<string, Record<string, unknown>>();
  /** Connector relays to worker-owned sink sockets (closed on respawn). */
  private readonly relays = new SinkSocketRelays((url, port) => {
    this.worker?.postMessage({ type: 'socket.open', url, port }, [port]);
  });
  private signatureRequest: { requests: Uint32Array; generation: number } | null = null;

  /** Pending editor-canvas captures by request id. */
  private captures = new Map<number, { resolve: (b: Blob) => void; reject: (e: Error) => void }>();
  private captureSeq = 0;

  constructor() {
    this.ready = new Promise<void>((resolve) => { this.readyResolve = resolve; });
    this.canvas = {
      init: offscreen => this.initCanvas(offscreen),
      post: (type, payload) => this.canvasPost(type, payload),
      capture: timeoutMs => this.captureCanvas(timeoutMs),
    };
    if (typeof window !== 'undefined') {
      this.spawn();
      this.watchdog = new Watchdog({ onStall: () => this.respawn() });
      this.watchdog.start();
    }
    else {
      // SSR: resolve immediately, no worker.
      this.readyResolve();
    }
  }

  // ── Subscriptions ─────────────────────────────

  onPreview(cb: (preview: EnginePreview) => void): () => void {
    return this.previews.add(cb);
  }

  onEvent(cb: (event: EngineEvent) => void): () => void {
    return this.events.add(cb);
  }

  // ── Worker lifecycle ──────────────────────────

  /** Creates the worker and wires its messages. */
  private spawn(): void {
    const worker = new Worker(new URL('./engine-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent) => {
      // Any message proves the worker alive (previews pause while the main
      // thread is busy; the worker's low-rate heartbeat covers idle times).
      if (this.worker === worker) this.watchdog?.beat();
      this.handleMessage(e.data as WorkerMessage);
    };
    // A worker that fails to load at all (module import/link error, e.g. a
    // missing or outdated `rs-engine-*` package) only reports here.
    worker.onerror = (e) => {
      console.error('[engine-worker] error:', e);
      const detail = e.message ? `: ${e.message}` : '';
      this.fail({ kind: 'load', message: `Engine worker failed to start${detail}. ${ENGINE_REBUILD_HINT}`, fatal: true });
    };
    this.worker = worker;
  }

  /** Routes one worker message. */
  private handleMessage(m: WorkerMessage): void {
    switch (m.type) {
      case 'ready':
        this.readyResolve();
        break;
      case 'heartbeat':
        // Low-rate liveness signal (watchdog beat above).
        break;
      case 'preview':
        // Preview path (D3): consumers run, then the ack lets the worker
        // post the next (latest) frame — previews never queue up here.
        {
          // [DEBUG-midi] temporary: first frame after the first packet of a press.
          const dbg = (globalThis as any).__pmMidi;
          if (dbg?.packets?.length && dbg.frame === null) dbg.frame = Math.round(performance.now() - dbg.at);
        }
        try {
          this.previews.emit({ dmx: m.dmx, elapsedMs: m.elapsedMs, clock: m.clock, signatures: m.signatures });
        }
        finally {
          this.worker?.postMessage({ type: 'preview-ack' });
        }
        break;
      case 'canvas.captured':
        this.settleCapture(m);
        break;
      case 'plugin-error':
      case 'plugin-log':
      case 'sink.error':
      case 'sink.stats':
        this.events.emit(m);
        break;
      case 'engine-error':
        this.fail(m.failure);
        break;
    }
  }

  /** Reports a failure; fatal ones stop the watchdog (nothing renders to watch). */
  private fail(failure: EngineFailure): void {
    if (failure.fatal) {
      if (this.failed) return; // report the first fatal cause only
      this.failed = true;
      this.watchdog?.stop();
    }
    console.error(`[engine] ${failure.kind} failure: ${failure.message}`);
    this.events.emit({ type: 'engine.failed', failure });
  }

  /**
   * Terminates a hung worker, starts a new one and replays the state.
   * Non-trusted plugins are suspended (ADR 0001 §6.7).
   */
  public respawn(): void {
    if (!this.worker) return;
    console.warn('[engine] worker stalled — respawning');
    this.worker.terminate();
    this.watchdog?.disarm();
    // The old worker's sockets died with it; connectors reconnect.
    this.relays.closeAll();
    this.spawn();
    this.suspended = [...this.plugins.keys()].filter(h => !this.isTrustedPlugin(h));
    this.replay();
    this.events.emit({ type: 'engine.respawned', suspended: this.suspended.slice() });
  }

  /** Re-sends everything to a fresh worker. */
  private replay(): void {
    const w = this.worker;
    if (!w) return;
    if (this.epoch !== null) w.postMessage({ type: 'epoch', epoch: this.epoch });
    w.postMessage({ type: 'bpm', bpm: this.bpm });
    w.postMessage({ type: 'speed', speed: this.speed });
    w.postMessage({ type: 'plugins-suspend', hashes: this.suspended });
    for (const [hash, wasm] of this.plugins) this.postPlugin(hash, wasm);
    for (const [packetType, data] of this.packets) this.postPacket(packetType, data);
    if (this.modifiersReplay) this.postModifiers(this.modifiersReplay.packet, this.modifiersReplay.plugins);
    if (this.signatureRequest) w.postMessage({ type: 'signatures-request', requests: this.signatureRequest.requests.slice(), generation: this.signatureRequest.generation });
    w.postMessage({ type: 'sinks', sinks: this.sinks });
  }

  // ── Packets ───────────────────────────────────

  private postPacket(packetType: number, data: Uint8Array): void {
    // [DEBUG-midi] temporary: packets sent after the last MIDI press.
    const dbg = (globalThis as any).__pmMidi;
    if (dbg?.packets && dbg.packets.length < 8) dbg.packets.push(`0x${packetType.toString(16)}@${Math.round(performance.now() - dbg.at)}ms`);
    const copy = data.slice();
    this.worker?.postMessage({ type: 'dispatch', packetType, data: copy.buffer }, [copy.buffer]);
  }

  dispatch(packetType: number, payload: Uint8Array): void {
    if (!this.worker) return;
    this.packets.set(packetType, payload.slice());
    this.postPacket(packetType, payload);
  }

  syncEffects(payload: Uint8Array): void {
    this.dispatch(EFFECTS_PACKET_TYPE, payload);
  }

  private postModifiers(packet: Uint8Array, plugins: string[]): void {
    // [DEBUG-midi] temporary
    const dbg = (globalThis as any).__pmMidi;
    if (dbg?.packets && dbg.packets.length < 8) dbg.packets.push(`mods@${Math.round(performance.now() - dbg.at)}ms`);
    const copy = packet.slice();
    this.worker?.postMessage({ type: 'modifiers-sync', packet: copy.buffer, plugins }, [copy.buffer]);
  }

  syncModifiers(packet: Uint8Array, plugins: string[]): void {
    this.modifiersReplay = { packet: packet.slice(), plugins: plugins.slice() };
    this.postModifiers(packet, plugins);
  }

  reset(): void {
    this.packets.clear();
    this.modifiersReplay = null;
    this.worker?.postMessage({ type: 'reset' });
  }

  // ── Plugins ───────────────────────────────────

  private postPlugin(hash: string, wasm: Uint8Array): void {
    const copy = wasm.slice();
    this.worker?.postMessage({ type: 'plugin-load', hash, wasm: copy.buffer }, [copy.buffer]);
  }

  loadPlugin(hash: string, wasm: Uint8Array): void {
    if (this.plugins.has(hash)) return;
    this.plugins.set(hash, wasm.slice());
    this.postPlugin(hash, wasm);
  }

  unloadPlugin(hash: string): void {
    this.plugins.delete(hash);
    this.worker?.postMessage({ type: 'plugin-unload', hash });
  }

  hasPlugin(hash: string): boolean {
    return this.plugins.has(hash);
  }

  resumePlugins(hashes: string[]): void {
    this.suspended = this.suspended.filter(h => !hashes.includes(h));
    this.worker?.postMessage({ type: 'plugins-suspend', hashes: this.suspended });
  }

  // ── Clock ─────────────────────────────────────

  setBpm(bpm: number): void {
    this.bpm = bpm;
    this.worker?.postMessage({ type: 'bpm', bpm });
  }

  setSpeed(speed: number): void {
    this.speed = speed;
    this.worker?.postMessage({ type: 'speed', speed });
  }

  setEpoch(epoch: number): void {
    this.epoch = epoch;
    this.worker?.postMessage({ type: 'epoch', epoch });
  }

  alignBeat(tapMs: number): void {
    this.worker?.postMessage({ type: 'beat-align', tapMs });
  }

  // ── Outputs ───────────────────────────────────

  setSinks(sinks: readonly SinkAssignment[]): void {
    // Plain JSON copies (structured clone; specs are serializable by contract).
    this.sinks = sinks.map(s => ({ connectorId: s.connectorId, spec: structuredClone(s.spec) }));
    this.worker?.postMessage({ type: 'sinks', sinks: this.sinks });
  }

  supportsSink(spec: OutputSinkSpec): boolean {
    return workerSupportsSink(spec);
  }

  openSinkSocket(url: string, handlers: SinkSocketHandlers): SinkSocket | null {
    if (!this.worker || this.failed || typeof MessageChannel === 'undefined') return null;
    return this.relays.openSocket(url, handlers);
  }

  requestSignatures(flat: Uint32Array, generation: number): void {
    this.signatureRequest = { requests: flat.slice(), generation };
    this.worker?.postMessage({ type: 'signatures-request', requests: flat.slice(), generation });
  }

  // ── Canvas (OffscreenCanvas in worker) ─────────

  /** Sends a canvas message and remembers it for respawn replay. */
  private canvasPost(type: string, payload: Record<string, unknown>): void {
    this.canvasState.set(type, payload);
    this.worker?.postMessage({ type, ...payload });
  }

  /** Transfers an OffscreenCanvas (again after each respawn) and replays canvas state. */
  private initCanvas(offscreen: OffscreenCanvas): void {
    this.worker?.postMessage({ type: 'canvas.init', offscreen }, [offscreen]);
    for (const [type, payload] of this.canvasState) this.worker?.postMessage({ type, ...payload });
  }

  /**
   * Captures the editor canvas (drawn in the worker) as a PNG blob. Rejects
   * after `timeoutMs` or when the worker has no canvas.
   */
  private captureCanvas(timeoutMs = 3_000): Promise<Blob> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error('engine worker is not running'));
    const requestId = ++this.captureSeq;
    return new Promise<Blob>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.captures.delete(requestId);
        reject(new Error('editor canvas capture timed out'));
      }, timeoutMs);
      this.captures.set(requestId, {
        resolve: (b) => { clearTimeout(timer); resolve(b); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      worker.postMessage({ type: 'canvas.capture', requestId });
    });
  }

  /** Resolves a capture answered by the worker. */
  private settleCapture(m: { requestId: number; png?: ArrayBuffer; error?: string }): void {
    const pending = this.captures.get(m.requestId);
    if (!pending) return;
    this.captures.delete(m.requestId);
    if (m.png) pending.resolve(new Blob([m.png], { type: 'image/png' }));
    else pending.reject(new Error(m.error ?? 'editor canvas capture failed'));
  }
}
