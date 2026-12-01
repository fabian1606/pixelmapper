/**
 * Native engine host of the desktop app (ADR 0005 D4/D6, P5).
 *
 * `rs-engine-core` runs natively on its own thread in `src-tauri/src/engine/`
 * and executes the real-time sinks there; the WASM engine worker is not
 * started. This class is the `EngineHost` over the `engine_*` commands:
 *
 * - **Commands** go through one ordered lane (`CommandLane`): binary data as
 *   raw IPC bodies with parameters in headers (like `midi_send`), the rest
 *   as JSON arguments.
 * - **Previews and events** arrive on one `Channel` (`engine_subscribe`):
 *   previews as `ArrayBuffer`s (`engine-preview.ts`), events as JSON shaped
 *   like `EngineEvent`. Every preview is acked after its consumers ran
 *   (the engine keeps at most two in flight and drops newer frames, D3).
 * - **Legacy connectors** (no native sink) are fed by the engine store from
 *   these previews (`OutputRouter.running()` decides who is skipped); the
 *   engine sends one per engine frame while the UI keeps up.
 * - **Sinks:** only kinds the engine runs natively reach `engine_set_sinks`
 *   (`isNativeSinkSpec`, `native-sinks.ts`: Art-Net over the built-in
 *   bridge, `serial-esp` on a native port). Everything else (`ws-frames`,
 *   WebSocket Art-Net, web port tokens) stays on the legacy path instead of
 *   ending in the engine's fatal "not supported" `sink.error`. Connectors
 *   with a native sink get no legacy frames (`OutputRouter.running()`).
 * - **Editor canvas:** `rs-engine-canvas` in a webview worker fed by
 *   previews (`PreviewCanvasHost`).
 *
 * **Page load.** The native engine outlives the page (light stays on during
 * a reload; the engine only drops the old channel). A new host therefore
 * subscribes, resets the engine and the clock to a fresh worker's defaults,
 * resumes all plugins, clears signature requests and sinks; the engine store
 * then sends the full state (its dispatch bookkeeping starts empty), the
 * plugins (`hasPlugin` is per page) and the `OutputRouter` its sinks.
 */
import { Channel, invoke } from '@tauri-apps/api/core';
import type { OutputSinkSpec } from '@pixelmapper/extension-api';
import { ENGINE_ABI_VERSION, type EngineFailure } from '../../utils/engine/engine-abi';
import { isDeltaPacket } from '../../utils/engine/packet-replay';
import type {
  EngineCanvasHost, EngineEvent, EngineHost, EnginePreview, SinkAssignment,
} from '../../utils/engine/engine-host';
import { CommandLane } from './engine-commands';
import { decodePreview, isPreviewMessage, PreviewDoubleBuffer } from './engine-preview';
import { PreviewCanvasHost, type CanvasWorkerLike } from './engine-canvas';
import { isNativeSinkSpec } from './native-sinks';

/** How to fix a native engine that does not match the app. */
export const NATIVE_ENGINE_REBUILD_HINT = 'Rebuild the desktop app (`bun run dev:tauri` or `bun run build:tauri`).';

/** Base tempo of a fresh engine (= the worker's start value). */
const DEFAULT_BPM = 120;

/** Answer of `engine_subscribe`. */
export interface NativeEngineInfo {
  abiVersion: number;
  framePeriodMs: number;
  previewMinIntervalMs: number;
  previewMaxInFlight: number;
}

/** Frame interval statistics of the engine thread (`engine_timing`). */
export interface NativeEngineTiming {
  frames: number;
  samples: number;
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  minMs: number;
  overruns: number;
}

/** Minimal listener set (a throwing listener does not stop the others). */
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

/** Options (tests). */
export interface TauriEngineHostOptions {
  /** Canvas worker factory. */
  spawnCanvasWorker?: () => CanvasWorkerLike;
  /** Subscribes to page unload (default: `pagehide` on `window`). */
  onUnload?: (cb: () => void) => void;
  /** Clock for the start epoch. */
  now?: () => number;
}

export class TauriEngineHost implements EngineHost {
  public readonly ready: Promise<void>;
  /** Unused natively (the engine suspends no plugins on a rebuild); kept for the contract. */
  public isTrustedPlugin: (hash: string) => boolean = () => false;
  public readonly canvas: EngineCanvasHost;

  private readonly canvasHost: PreviewCanvasHost;
  private readonly lane = new CommandLane(e => console.warn('[engine] native command failed:', e));
  private readonly channel = new Channel<unknown>();
  private readyResolve!: () => void;
  /** True after a fatal failure: commands are dropped. */
  private failed = false;
  private disposed = false;
  /** Malformed previews already logged. */
  private reportedBadPreview = false;
  /** Recycled DMX buffers of decoded previews (see `PreviewDoubleBuffer`). */
  private readonly previewBuffers = new PreviewDoubleBuffer();

  private readonly previews = new Listeners<EnginePreview>();
  private readonly events = new Listeners<EngineEvent>();

  /** Plugin hashes this page sent (`hasPlugin`). */
  private readonly plugins = new Set<string>();
  /** Running plugin loads per hash (an unload waits for its load). */
  private readonly loading = new Map<string, Promise<unknown>>();
  /** Plugins the engine reported suspended (`engine.respawned`). */
  private suspended: string[] = [];

  constructor(options: TauriEngineHostOptions = {}) {
    this.ready = new Promise<void>((resolve) => { this.readyResolve = resolve; });
    this.canvasHost = new PreviewCanvasHost(e => this.handleEvent(e), options.spawnCanvasWorker);
    this.canvas = this.canvasHost;
    this.channel.onmessage = m => this.handleMessage(m);
    this.start((options.now ?? Date.now)());
    const onUnload = options.onUnload ?? ((cb: () => void) => {
      if (typeof window !== 'undefined') window.addEventListener('pagehide', cb, { once: true });
    });
    onUnload(() => this.dispose());
  }

  // ── Lifecycle ─────────────────────────────────

  /** Subscribes, checks the ABI and resets the engine to a fresh state (see file comment). */
  private start(nowMs: number): void {
    this.lane.push(null, () => invoke<NativeEngineInfo>('engine_subscribe', { onMessage: this.channel }).then(
      info => this.handshake(info),
      (e: unknown) => this.fail({ kind: 'load', message: `Native engine failed to start: ${String(e)}. ${NATIVE_ENGINE_REBUILD_HINT}`, fatal: true }),
    ));
    this.command('engine_reset');
    this.command('engine_set_bpm', { bpm: DEFAULT_BPM }, 'bpm');
    this.command('engine_set_epoch', { epoch: nowMs });
    this.command('engine_set_speed', { speed: 1 });
    this.command('engine_suspend_plugins', { hashes: [] });
    this.raw('engine_request_signatures', new Uint8Array(0), { 'x-generation': '0' }, 'signatures');
    this.command('engine_set_sinks', { sinks: [] }, 'sinks');
  }

  /** Checks the engine's ABI like the worker's handshake (`engine-abi.ts`). */
  private handshake(info: NativeEngineInfo): void {
    if (info.abiVersion !== ENGINE_ABI_VERSION) {
      this.fail({
        kind: 'abi',
        message: `Engine build does not match the app: native engine ABI ${info.abiVersion}, app expects ${ENGINE_ABI_VERSION}. ${NATIVE_ENGINE_REBUILD_HINT}`,
        fatal: true,
      });
      return;
    }
    this.readyResolve();
  }

  /** Reports a failure; a fatal one stops all further commands (nothing renders). */
  private fail(failure: EngineFailure): void {
    if (failure.fatal) {
      if (this.failed) return; // report the first fatal cause only
      this.failed = true;
      this.lane.close();
    }
    console.error(`[engine] ${failure.kind} failure: ${failure.message}`);
    this.events.emit({ type: 'engine.failed', failure });
  }

  /** Stops previews to this page (the engine and its sinks keep running). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.canvasHost.dispose();
    if (!this.failed) invoke('engine_unsubscribe').catch(() => { /* page is going away */ });
    this.lane.close();
  }

  /** Frame interval statistics of the engine thread (diagnostics); null before it started. */
  timing(): Promise<NativeEngineTiming | null> {
    return invoke<NativeEngineTiming | null>('engine_timing');
  }

  // ── Channel ───────────────────────────────────

  /** Routes one channel message: previews (binary) or events (JSON). */
  private handleMessage(message: unknown): void {
    if (this.disposed) return;
    if (isPreviewMessage(message)) this.handlePreview(message);
    else if (message && typeof message === 'object' && 'type' in message) this.handleEvent(message as EngineEvent);
  }

  /**
   * One preview: the consumers (UI and legacy connectors), then the canvas;
   * the ack goes out last (also when a consumer threw), so the engine sends
   * the next preview only once this one was handled.
   */
  private handlePreview(message: ArrayBuffer | Uint8Array): void {
    const decoded = decodePreview(message, length => this.previewBuffers.take(length));
    if (!decoded) {
      if (!this.reportedBadPreview) console.warn('[engine] malformed preview skipped');
      this.reportedBadPreview = true;
      return;
    }
    const { preview, seq } = decoded;
    try {
      this.previews.emit(preview);
      this.canvasHost.draw(preview.dmx, preview.elapsedMs);
    }
    finally {
      // Acks are cumulative and the engine ignores stale ones, so they
      // bypass the ordered lane (never stuck behind a plugin compile).
      invoke('engine_preview_ack', { seq }).catch(e => console.warn('[engine] preview ack failed:', e));
    }
  }

  /** One event of the engine (or the canvas worker). */
  private handleEvent(event: EngineEvent): void {
    switch (event.type) {
      case 'engine.failed':
        this.fail(event.failure);
        break;
      case 'engine.respawned':
        // The engine was rebuilt after a panic; `EffectEngine` bumps its
        // generation, so `FixtureCanvas` transfers a fresh OffscreenCanvas
        // into a fresh canvas worker.
        this.suspended = event.suspended.slice();
        this.canvasHost.restart();
        this.events.emit(event);
        break;
      case 'plugin-error':
      case 'plugin-log':
      case 'sink.error':
      case 'sink.stats':
        this.events.emit(event);
        break;
      default:
        console.warn('[engine] unknown native event:', event);
    }
  }

  // ── Subscriptions ─────────────────────────────

  onPreview(cb: (preview: EnginePreview) => void): () => void {
    return this.previews.add(cb);
  }

  onEvent(cb: (event: EngineEvent) => void): () => void {
    return this.events.add(cb);
  }

  // ── Command encoding ──────────────────────────

  /** Queues a command with JSON arguments. */
  private command(cmd: string, args?: Record<string, unknown>, key: string | null = null): void {
    if (this.failed) return;
    this.lane.push(key, () => invoke(cmd, args));
  }

  /** Queues a command with a raw body (copied now) and header parameters. */
  private raw(cmd: string, body: Uint8Array, headers: Record<string, string>, key: string | null = null): void {
    if (this.failed) return;
    const bytes = body.slice();
    this.lane.push(key, () => invoke(cmd, bytes, { headers }));
  }

  // ── Packets ───────────────────────────────────

  dispatch(packetType: number, payload: Uint8Array): void {
    // Deltas (0x1B, 0x1C) change part of the state: never replaced in the queue.
    this.raw('engine_dispatch', payload, { 'x-packet-type': String(packetType) }, isDeltaPacket(packetType) ? null : `packet:${packetType}`);
  }

  syncModifiers(packet: Uint8Array, plugins: string[]): void {
    this.raw('engine_sync_modifiers', packet, { 'x-plugins': JSON.stringify(plugins) }, 'modifiers');
  }

  syncEffects(payload: Uint8Array): void {
    // Same coalescing key as a 0x17 `dispatch` (the engine treats both alike).
    this.raw('engine_sync_effects', payload, {}, 'packet:23');
  }

  reset(): void {
    this.command('engine_reset');
  }

  // ── Plugins ───────────────────────────────────

  loadPlugin(hash: string, wasm: Uint8Array): void {
    if (this.failed || this.plugins.has(hash)) return;
    this.plugins.add(hash);
    // Not on the lane: the command returns only after the module compiled
    // (on a native worker thread), which must not hold back packets. Order
    // does not matter: the engine retries disabled instances on load.
    const bytes = wasm.slice();
    const load = invoke('engine_load_plugin', bytes, { headers: { 'x-plugin-hash': hash } })
      .catch((e: unknown) => console.warn(`[engine] loading plugin ${hash} failed:`, e))
      .finally(() => { if (this.loading.get(hash) === load) this.loading.delete(hash); });
    this.loading.set(hash, load);
  }

  unloadPlugin(hash: string): void {
    if (this.failed) return;
    this.plugins.delete(hash);
    const send = () => this.command('engine_unload_plugin', { hash });
    const load = this.loading.get(hash);
    if (load) void load.then(send);
    else send();
  }

  hasPlugin(hash: string): boolean {
    return this.plugins.has(hash);
  }

  resumePlugins(hashes: string[]): void {
    this.suspended = this.suspended.filter(h => !hashes.includes(h));
    this.command('engine_suspend_plugins', { hashes: this.suspended });
  }

  // ── Clock ─────────────────────────────────────

  setBpm(bpm: number): void {
    this.command('engine_set_bpm', { bpm }, 'bpm');
  }

  setSpeed(speed: number): void {
    this.command('engine_set_speed', { speed });
  }

  setEpoch(epoch: number): void {
    this.command('engine_set_epoch', { epoch });
  }

  alignBeat(tapMs: number): void {
    this.command('engine_align_beat', { tapMs });
  }

  // ── Outputs ───────────────────────────────────

  /** Only natively supported sinks reach the engine (see file comment). */
  setSinks(sinks: readonly SinkAssignment[]): void {
    // Plain JSON snapshot now (specs are JSON by contract; the lane may send later).
    const native = sinks
      .filter(s => isNativeSinkSpec(s.spec))
      .map(s => ({ connectorId: s.connectorId, spec: JSON.parse(JSON.stringify(s.spec)) as OutputSinkSpec }));
    this.command('engine_set_sinks', { sinks: native }, 'sinks');
  }

  supportsSink(spec: OutputSinkSpec): boolean {
    return isNativeSinkSpec(spec);
  }

  requestSignatures(flat: Uint32Array, generation: number): void {
    // The body is the array's bytes: u32 little endian (all supported desktop targets are LE).
    const bytes = new Uint8Array(flat.buffer, flat.byteOffset, flat.byteLength);
    this.raw('engine_request_signatures', bytes, { 'x-generation': String(generation >>> 0) }, 'signatures');
  }
}

/** Creates the engine host of the desktop app (one per page; the engine store owns it). */
export function createTauriEngineHost(): EngineHost {
  return new TauriEngineHost();
}
