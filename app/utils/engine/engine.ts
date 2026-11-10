/**
 * Main-thread owner of the engine worker.
 *
 * Forwards packets, tempo, clock epoch, plugin modules and canvas messages to
 * the worker and receives rendered frames. Keeps the latest state of each so
 * the watchdog (plan P3.10) can terminate a hung worker, respawn it and
 * replay everything — with non-built-in plugins suspended.
 */
import { reactive, ref, shallowRef, type Ref } from 'vue';
import { Watchdog } from '~/utils/plugins/watchdog';
import type { ModifierInstance } from './types';
import type { SignatureFrame } from '~/utils/extensions/live-hub';
import { ENGINE_REBUILD_HINT, type EngineFailure } from './engine-abi';

/** Effects packet type (= `TYPE_EFFECTS_BIN` in binary-encoder.ts; kept local to avoid importing the encoder here). */
const EFFECTS_PACKET_TYPE = 0x17;

/** Events reported by the worker's plugin bridge. */
export type PluginEvent =
  | { type: 'plugin-error'; instance: number; hash: string; message: string; reason: string }
  | { type: 'plugin-log'; hash: string; message: string };

/**
 * Tempo layers of a rendered frame (architecture/engine.md): base beat (the
 * music, incl. tap nudges) → speed multiplier → effective beat / speed time.
 */
export interface FrameClock {
  /** Effective beats since the epoch (beat-mode modifiers). */
  beatTime: number;
  /** Base beats since the epoch (the music; beat indicators). */
  baseBeat: number;
  /** Wall time scaled by the multiplier, ms (time-mode modifiers). */
  speedTimeMs: number;
  /** Active speed multiplier (switches on the next common beat). */
  speed: number;
}

export class EffectEngine {
  /** The modifier list (shared with the engine store's `modifiers`). */
  public modifiers = reactive<ModifierInstance[]>([]);
  /** Blend mode for new modifiers; the stack-mode selector applies it to all. */
  /** Modifier selected in the UI (spatial handles, editor). */
  public activeModifier: Ref<ModifierInstance | null> = ref(null);
  public globalBpm = ref<number>(120);

  /** Latest DMX frame received from the worker. */
  public dmxBuffer: Uint8Array = new Uint8Array(512);
  /** Wall-clock time (ms) of the latest frame; 0 before the first one. */
  public lastFrameAt = 0;
  /** Tempo layers the worker reported with the latest frame. */
  private lastClock: FrameClock = { beatTime: 0, baseBeat: 0, speedTimeMs: 0, speed: 1 };
  /** Base tempo / speed multiplier last sent to the worker. */
  private baseBpm = 120;
  private speed = 1;

  /** Resolves when the (first) worker WASM engine is ready. */
  public readonly ready: Promise<void>;

  /**
   * Called for every rendered frame (engine store). `beatTime` is the
   * engine's beat time of the frame (effect timeline playhead, plan §4.4).
   */
  public onFrame: ((dmx: Uint8Array, elapsedMs: number, signatures?: SignatureFrame) => void) | null = null;

  /** Called for plugin errors/logs from the worker. */
  public onPluginEvent: ((event: PluginEvent) => void) | null = null;

  /** Called after a watchdog respawn with the suspended plugin hashes. */
  public onRespawn: ((suspended: string[]) => void) | null = null;

  /** Decides which plugins stay active after a stall (built-ins). */
  public isTrustedPlugin: (hash: string) => boolean = () => false;

  /** Bumped on every respawn; the canvas re-transfers a fresh OffscreenCanvas. */
  public readonly generation = shallowRef(0);

  /** Hashes suspended by the watchdog (cleared via `resumePlugins`). */
  public readonly suspendedPlugins = shallowRef<string[]>([]);

  /**
   * Fatal engine failure (WASM missing, failed to load, ABI mismatch): no
   * frames are rendered while set. Live output readers must check it instead
   * of reporting the (all-zero) DMX buffer as real output.
   */
  public readonly failure = shallowRef<EngineFailure | null>(null);

  /** Called for every engine failure (fatal and non-fatal); the store shows a toast. */
  public onFailure: ((failure: EngineFailure) => void) | null = null;

  private worker: Worker | null = null;
  private readyResolve!: () => void;
  private watchdog: Watchdog | null = null;

  // Replay state for respawns.
  private packets = new Map<number, Uint8Array>();
  private modifiersReplay: { packet: Uint8Array; plugins: string[] } | null = null;
  private plugins = new Map<string, Uint8Array>();
  private epoch: number | null = null;
  private canvasState = new Map<string, Record<string, unknown>>();
  private signatureRequest: { requests: Uint32Array; generation: number } | null = null;

  constructor() {
    this.ready = new Promise<void>((resolve) => { this.readyResolve = resolve; });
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

  // ── Worker lifecycle ──────────────────────────

  /** Creates the worker and wires its messages. */
  private spawn(): void {
    const worker = new Worker(new URL('./engine-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent) => {
      const m = e.data as { type: string; dmx?: Uint8Array; elapsedMs?: number; clock?: FrameClock; signatures?: SignatureFrame };
      if (m.type === 'ready') {
        this.readyResolve();
        this.watchdog?.beat();
      }
      else if (m.type === 'frame' && m.dmx && m.elapsedMs !== undefined) {
        this.watchdog?.beat();
        this.dmxBuffer = m.dmx;
        this.lastFrameAt = Date.now();
        if (m.clock) this.lastClock = m.clock;
        // [DEBUG-midi] temporary: first frame after the first packet of a press.
        const dbg = (globalThis as any).__pmMidi;
        if (dbg?.packets?.length && dbg.frame === null) dbg.frame = Math.round(performance.now() - dbg.at);
        this.onFrame?.(m.dmx, m.elapsedMs, m.signatures);
      }
      else if (m.type === 'canvas.captured') {
        this.settleCapture(e.data as { requestId: number; png?: ArrayBuffer; error?: string });
      }
      else if (m.type === 'plugin-error' || m.type === 'plugin-log') {
        this.onPluginEvent?.(e.data as PluginEvent);
      }
      else if (m.type === 'engine-error') {
        this.fail((e.data as { failure: EngineFailure }).failure);
      }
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

  /** Records a failure; fatal ones stop the watchdog (nothing renders to watch). */
  private fail(failure: EngineFailure): void {
    if (failure.fatal) {
      if (this.failure.value?.fatal) return; // report the first fatal cause only
      this.failure.value = failure;
      this.watchdog?.stop();
    }
    console.error(`[engine] ${failure.kind} failure: ${failure.message}`);
    this.onFailure?.(failure);
  }

  /**
   * Terminates a hung worker, starts a new one and replays the state.
   * Non-trusted plugins are suspended (ADR §6.7).
   */
  public respawn(): void {
    if (!this.worker) return;
    console.warn('[engine] worker stalled — respawning');
    this.worker.terminate();
    this.watchdog?.disarm();
    this.spawn();

    const suspended = [...this.plugins.keys()].filter(h => !this.isTrustedPlugin(h));
    this.suspendedPlugins.value = suspended;
    this.replay();
    this.generation.value++;
    this.onRespawn?.(suspended);
  }

  /** Re-sends everything to a fresh worker. */
  private replay(): void {
    const w = this.worker;
    if (!w) return;
    if (this.epoch !== null) w.postMessage({ type: 'epoch', epoch: this.epoch });
    w.postMessage({ type: 'bpm', bpm: this.baseBpm });
    w.postMessage({ type: 'speed', speed: this.speed });
    w.postMessage({ type: 'plugins-suspend', hashes: this.suspendedPlugins.value });
    for (const [hash, wasm] of this.plugins) this.postPlugin(hash, wasm);
    for (const [packetType, data] of this.packets) this.postPacket(packetType, data);
    if (this.modifiersReplay) this.postModifiers(this.modifiersReplay.packet, this.modifiersReplay.plugins);
    if (this.signatureRequest) this.worker?.postMessage({ type: 'signatures-request', ...this.signatureRequest });
  }

  /** Re-enables suspended plugins (one action from the UI). */
  public resumePlugins(hashes: string[] = this.suspendedPlugins.value): void {
    this.suspendedPlugins.value = this.suspendedPlugins.value.filter(h => !hashes.includes(h));
    this.worker?.postMessage({ type: 'plugins-suspend', hashes: this.suspendedPlugins.value });
  }

  // ── Packets / tempo / clock ───────────────────

  private postPacket(packetType: number, data: Uint8Array): void {
    // [DEBUG-midi] temporary: packets sent after the last MIDI press.
    const dbg = (globalThis as any).__pmMidi;
    if (dbg?.packets && dbg.packets.length < 8) dbg.packets.push(`0x${packetType.toString(16)}@${Math.round(performance.now() - dbg.at)}ms`);
    const copy = data.slice();
    this.worker?.postMessage({ type: 'dispatch', packetType, data: copy.buffer }, [copy.buffer]);
  }

  /** Dispatches a binary packet payload (cached for respawns). */
  public dispatch(packetType: number, data: Uint8Array): number {
    if (!this.worker) return -1;
    this.packets.set(packetType, data.slice());
    this.postPacket(packetType, data);
    return 0;
  }

  /**
   * Sends the effects packet (`buildEffectsBin`, framed; the 5-byte header is
   * stripped here). Cached and replayed after a respawn like every packet.
   */
  public syncEffects(packet: Uint8Array): number {
    return this.dispatch(EFFECTS_PACKET_TYPE, packet.subarray(5));
  }

  /** Sends the base tempo (the music; the multiplier is applied in the engine). */
  public postBpm(bpm: number): void {
    this.baseBpm = bpm;
    this.worker?.postMessage({ type: 'bpm', bpm });
  }

  /** Requests a speed multiplier; the engine switches on the next common beat. */
  public postSpeed(speed: number): void {
    this.speed = speed;
    this.worker?.postMessage({ type: 'speed', speed });
  }

  public postEpoch(epoch: number): void {
    this.epoch = epoch;
    this.worker?.postMessage({ type: 'epoch', epoch });
  }

  /** Nudges the beat grid onto a tap at `tapMs` (wall clock) without a phase jump. */
  public postBeatAlign(tapMs: number): void {
    this.worker?.postMessage({ type: 'beat-align', tapMs });
  }

  /**
   * Tempo layers at `nowMs` (wall clock), as the engine renders them: the
   * worker's values of the latest frame, extrapolated at the frame's tempo
   * (a frame is only a few ms old). Before the first frame: constant tempo
   * since the epoch.
   */
  public clockAt(nowMs: number = Date.now()): FrameClock {
    const c = this.lastClock;
    if (this.lastFrameAt === 0) {
      const dt = Math.max(0, nowMs - (this.epoch ?? nowMs));
      const base = (dt * this.baseBpm) / 60000;
      return { beatTime: base * this.speed, baseBeat: base, speedTimeMs: dt * this.speed, speed: this.speed };
    }
    const dt = nowMs - this.lastFrameAt;
    const base = c.baseBeat + (dt * this.baseBpm) / 60000;
    return {
      beatTime: Math.max(0, c.beatTime + ((dt * this.baseBpm) / 60000) * c.speed),
      baseBeat: Math.max(0, base),
      speedTimeMs: Math.max(0, c.speedTimeMs + dt * c.speed),
      speed: c.speed,
    };
  }

  /** Effective beats (base beat × speed) since the epoch at `nowMs`. */
  public beatTimeAt(nowMs: number = Date.now()): number {
    return this.clockAt(nowMs).beatTime;
  }

  public reset(): void {
    this.packets.clear();
    this.modifiersReplay = null;
    this.worker?.postMessage({ type: 'reset' });
  }

  // ── Plugins ───────────────────────────────────

  private postPlugin(hash: string, wasm: Uint8Array): void {
    const copy = wasm.slice();
    this.worker?.postMessage({ type: 'plugin-load', hash, wasm: copy.buffer }, [copy.buffer]);
  }

  private postModifiers(packet: Uint8Array, plugins: string[]): void {
    // [DEBUG-midi] temporary
    const dbg = (globalThis as any).__pmMidi;
    if (dbg?.packets && dbg.packets.length < 8) dbg.packets.push(`mods@${Math.round(performance.now() - dbg.at)}ms`);
    const copy = packet.slice();
    this.worker?.postMessage({ type: 'modifiers-sync', packet: copy.buffer, plugins }, [copy.buffer]);
  }

  /** Loads a plugin module into the worker (idempotent). */
  public loadPlugin(hash: string, wasm: Uint8Array): void {
    if (this.plugins.has(hash)) return;
    this.plugins.set(hash, wasm.slice());
    this.postPlugin(hash, wasm);
  }

  /** Unloads a plugin module. */
  public unloadPlugin(hash: string): void {
    this.plugins.delete(hash);
    this.worker?.postMessage({ type: 'plugin-unload', hash });
  }

  /** True when the plugin module was sent to the worker. */
  public hasPlugin(hash: string): boolean {
    return this.plugins.has(hash);
  }

  /** Sends the modifiers packet with its plugin table (cached for respawns). */
  public syncModifiers(packet: Uint8Array, plugins: string[]): void {
    this.modifiersReplay = { packet: packet.slice(), plugins: plugins.slice() };
    this.postModifiers(packet, plugins);
  }

  // ── Live values ───────────────────────────────

  /**
   * Requests signature tuples for live values: flat (group index,
   * signature id) pairs, echoed with `generation` in frame messages.
   */
  public requestSignatures(requests: Uint32Array, generation: number): void {
    this.signatureRequest = { requests: requests.slice(), generation };
    this.worker?.postMessage({ type: 'signatures-request', requests: requests.slice(), generation });
  }

  // ── Canvas (OffscreenCanvas in worker) ─────────

  /** Sends a canvas message and remembers it for respawn replay. */
  private canvasPost(type: string, payload: Record<string, unknown>): void {
    this.canvasState.set(type, payload);
    this.worker?.postMessage({ type, ...payload });
  }

  /** Transfers an OffscreenCanvas (again after each respawn) and replays canvas state. */
  public initCanvas(offscreen: OffscreenCanvas): void {
    this.worker?.postMessage({ type: 'canvas.init', offscreen }, [offscreen]);
    for (const [type, payload] of this.canvasState) this.worker?.postMessage({ type, ...payload });
  }

  public resizeCanvas(w: number, h: number): void {
    this.canvasPost('canvas.resize', { viewportW: w, viewportH: h });
  }

  public syncCanvasFixtures(json: string): void {
    this.canvasPost('canvas.sync_fixtures', { json });
  }

  public setCanvasCamera(x: number, y: number, scale: number): void {
    this.canvasPost('canvas.set_camera', { cameraX: x, cameraY: y, cameraScale: scale });
  }

  public setCanvasViewport(w: number, h: number): void {
    this.canvasPost('canvas.set_viewport', { viewportW: w, viewportH: h });
  }

  public setCanvasWorld(w: number, h: number): void {
    this.canvasPost('canvas.set_world', { worldW: w, worldH: h });
  }

  /** View face of the editor canvas (`VIEW_FACE_ID`; side faces draw a ground line). */
  public setCanvasFace(faceId: number): void {
    this.canvasPost('canvas.set_face', { faceId });
  }

  public setCanvasMarquee(active: boolean, sx: number, sy: number, ex: number, ey: number): void {
    this.canvasPost('canvas.set_marquee', {
      marqueeActive: active, marqueeSx: sx, marqueeSy: sy, marqueeEx: ex, marqueeEy: ey,
    });
  }

  public setCanvasSelected(ids: Array<string | number>): void {
    this.canvasPost('canvas.set_selected', { ids });
  }

  public setCanvasRemoteSelections(json: string): void {
    this.canvasPost('canvas.set_remote_selections', { json });
  }

  /** Member mode outlines: JSON `{ members: id[], dimmed: id[] }` (empty lists = off). */
  public setCanvasEffectFocus(json: string): void {
    this.canvasPost('canvas.set_effect_focus', { json });
  }

  /** Pending editor-canvas captures by request id. */
  private captures = new Map<number, { resolve: (b: Blob) => void; reject: (e: Error) => void }>();
  private captureSeq = 0;

  /**
   * Captures the editor canvas (drawn in the worker) as a PNG blob — used by
   * the agent `screenshot` tool. Rejects after `timeoutMs` or when the
   * worker has no canvas.
   */
  public captureCanvas(timeoutMs = 3_000): Promise<Blob> {
    if (!this.worker) return Promise.reject(new Error('engine worker is not running'));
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
      this.worker!.postMessage({ type: 'canvas.capture', requestId });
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

  // ── Modifier list ─────────────────────────────

  /** Replaces the modifier list in place (keeps the reactive array identity). */
  public setModifiers(list: ModifierInstance[]): void {
    this.modifiers.splice(0, this.modifiers.length, ...list);
  }

  /** Appends a modifier. */
  public addModifier(m: ModifierInstance): void {
    this.modifiers.push(m);
  }

  /** No-op — the worker renders on its own interval. */
  public render(_timeMs: number, _deltaTimeMs: number): void {}
}
