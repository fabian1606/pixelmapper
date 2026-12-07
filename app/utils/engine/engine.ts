/**
 * `EffectEngine` — the app-side facade over the platform's engine host.
 *
 * The host (`EngineHost`, ADR 0005 D4) runs `rs-engine-core`: web = WASM in
 * a Web Worker, desktop = native (P5). This facade adds what the UI needs
 * on top, independent of the host: the modifier list and selection, the
 * latest preview (`dmxBuffer`, `lastFrameAt`) and the tempo layers
 * extrapolated from it (`clockAt`), the failure / respawn state as refs,
 * and the editor-canvas helpers. Feature code uses this class; only the
 * engine store chooses the host (`createEngineHost()` from `#platform`).
 */
import { reactive, ref, shallowRef, type Ref } from 'vue';
import type { ModifierInstance } from './types';
import type { SignatureFrame } from '~/utils/extensions/live-hub';
import type { OutputSinkEvent, OutputSinkSpec, SinkSocket, SinkSocketHandlers } from '@pixelmapper/extension-api';
import type { EngineFailure } from './engine-abi';
import type { EngineHost, EnginePreview, FrameClock, PluginEvent, SinkAssignment } from './engine-host';

export type { FrameClock, PluginEvent } from './engine-host';

export class EffectEngine {
  /** The modifier list (shared with the engine store's `modifiers`). */
  public modifiers = reactive<ModifierInstance[]>([]);
  /** Modifier selected in the UI (spatial handles, editor). */
  public activeModifier: Ref<ModifierInstance | null> = ref(null);
  public globalBpm = ref<number>(120);

  /** DMX of the latest preview (D3: read-only, at most display rate). */
  public dmxBuffer: Uint8Array = new Uint8Array(512);
  /** Wall-clock time (ms) of the latest preview; 0 before the first one. */
  public lastFrameAt = 0;
  /** Tempo layers of the latest preview. */
  private lastClock: FrameClock = { beatTime: 0, baseBeat: 0, speedTimeMs: 0, speed: 1 };
  /** Base tempo / speed multiplier / epoch last sent to the host. */
  private baseBpm = 120;
  private speed = 1;
  private epoch: number | null = null;

  /** Resolves when the (first) engine is ready. */
  public readonly ready: Promise<void>;

  /**
   * Called for every preview (D3: coalesced to display rate, latest wins).
   * All UI readers (faders, live hub, live bus, agent screenshots) and the
   * legacy connector path (connectors without a running sink) use it.
   */
  public onPreview: ((dmx: Uint8Array, elapsedMs: number, signatures?: SignatureFrame) => void) | null = null;

  /** Called for plugin errors/logs from the host. */
  public onPluginEvent: ((event: PluginEvent) => void) | null = null;

  /** Called for status events of running output sinks (`OutputRouter`). */
  public onSinkEvent: ((event: OutputSinkEvent) => void) | null = null;

  /** Called after a respawn with the suspended plugin hashes. */
  public onRespawn: ((suspended: string[]) => void) | null = null;

  /** Bumped on every respawn; the canvas re-transfers a fresh OffscreenCanvas. */
  public readonly generation = shallowRef(0);

  /** Hashes suspended after a respawn (cleared via `resumePlugins`). */
  public readonly suspendedPlugins = shallowRef<string[]>([]);

  /**
   * Fatal engine failure (WASM missing, failed to load, ABI mismatch): no
   * frames are rendered while set. Live output readers must check it instead
   * of reporting the (all-zero) DMX buffer as real output.
   */
  public readonly failure = shallowRef<EngineFailure | null>(null);

  /** Called for every engine failure (fatal and non-fatal); the store shows a toast. */
  public onFailure: ((failure: EngineFailure) => void) | null = null;

  constructor(private readonly host: EngineHost) {
    this.ready = host.ready;
    host.onPreview(p => this.handlePreview(p));
    host.onEvent((e) => {
      switch (e.type) {
        case 'plugin-error':
        case 'plugin-log':
          this.onPluginEvent?.(e);
          break;
        case 'engine.failed':
          if (e.failure.fatal && !this.failure.value) this.failure.value = e.failure;
          this.onFailure?.(e.failure);
          break;
        case 'engine.respawned':
          this.suspendedPlugins.value = e.suspended;
          this.generation.value++;
          this.onRespawn?.(e.suspended);
          break;
        case 'sink.error':
        case 'sink.stats':
          this.onSinkEvent?.(e);
          break;
      }
    });
  }

  /** Decides which plugins stay active after a stall (built-ins). */
  public get isTrustedPlugin(): (hash: string) => boolean {
    return this.host.isTrustedPlugin;
  }

  public set isTrustedPlugin(fn: (hash: string) => boolean) {
    this.host.isTrustedPlugin = fn;
  }

  // ── Previews / frames ─────────────────────────

  /** Latest preview → `dmxBuffer`, clock, then the store's consumer. */
  private handlePreview(p: EnginePreview): void {
    this.dmxBuffer = p.dmx;
    this.lastFrameAt = Date.now();
    this.lastClock = p.clock;
    this.onPreview?.(p.dmx, p.elapsedMs, p.signatures);
  }

  /** Re-enables suspended plugins (one action from the UI). */
  public resumePlugins(hashes: string[] = this.suspendedPlugins.value): void {
    this.suspendedPlugins.value = this.suspendedPlugins.value.filter(h => !hashes.includes(h));
    this.host.resumePlugins(hashes);
  }

  // ── Packets / tempo / clock ───────────────────

  /** Dispatches a binary packet payload (cached by the host for respawns). */
  public dispatch(packetType: number, data: Uint8Array): void {
    this.host.dispatch(packetType, data);
  }

  /**
   * Sends the effects packet (`buildEffectsBin`, framed; the 5-byte header is
   * stripped here). Cached and replayed after a respawn like every packet.
   */
  public syncEffects(packet: Uint8Array): void {
    this.host.syncEffects(packet.subarray(5));
  }

  /** Sends the base tempo (the music; the multiplier is applied in the engine). */
  public postBpm(bpm: number): void {
    this.baseBpm = bpm;
    this.host.setBpm(bpm);
  }

  /** Requests a speed multiplier; the engine switches on the next common beat. */
  public postSpeed(speed: number): void {
    this.speed = speed;
    this.host.setSpeed(speed);
  }

  public postEpoch(epoch: number): void {
    this.epoch = epoch;
    this.host.setEpoch(epoch);
  }

  /** Nudges the beat grid onto a tap at `tapMs` (wall clock) without a phase jump. */
  public postBeatAlign(tapMs: number): void {
    this.host.alignBeat(tapMs);
  }

  /**
   * Tempo layers at `nowMs` (wall clock), as the engine renders them: the
   * values of the latest preview, extrapolated at its tempo (a preview is
   * at most a display frame old). Before the first preview: constant tempo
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
    this.host.reset();
  }

  // ── Plugins ───────────────────────────────────

  /** Loads a plugin module into the engine (idempotent). */
  public loadPlugin(hash: string, wasm: Uint8Array): void {
    this.host.loadPlugin(hash, wasm);
  }

  /** Unloads a plugin module. */
  public unloadPlugin(hash: string): void {
    this.host.unloadPlugin(hash);
  }

  /** True when the plugin module was sent to the engine. */
  public hasPlugin(hash: string): boolean {
    return this.host.hasPlugin(hash);
  }

  /** Sends the modifiers packet with its plugin table (cached for respawns). */
  public syncModifiers(packet: Uint8Array, plugins: string[]): void {
    this.host.syncModifiers(packet, plugins);
  }

  // ── Outputs / live values ─────────────────────

  /** Real-time output sinks of the connectors (`OutputRouter`, ADR 0005 D2). */
  public setSinks(sinks: readonly SinkAssignment[]): void {
    this.host.setSinks(sinks);
  }

  /** True when the host runs this sink (else its connector stays on the legacy path). */
  public supportsSink(spec: OutputSinkSpec): boolean {
    return this.host.supportsSink?.(spec) ?? false;
  }

  /** Opens a host-owned socket for a connector (`sinkSockets`, API 1.10); null when the host owns none. */
  public openSinkSocket(url: string, handlers: SinkSocketHandlers): SinkSocket | null {
    return this.host.openSinkSocket?.(url, handlers) ?? null;
  }

  /**
   * Requests signature tuples for live values: flat (group index,
   * signature id) pairs, echoed with `generation` in previews.
   */
  public requestSignatures(requests: Uint32Array, generation: number): void {
    this.host.requestSignatures(requests, generation);
  }

  // ── Canvas (drawn by the host) ────────────────

  /** Transfers an OffscreenCanvas (again after each respawn) and replays canvas state. */
  public initCanvas(offscreen: OffscreenCanvas): void {
    this.host.canvas.init(offscreen);
  }

  public resizeCanvas(w: number, h: number): void {
    this.host.canvas.post('canvas.resize', { viewportW: w, viewportH: h });
  }

  /**
   * Fixture scene of the editor canvas: the complete payload of
   * `canvas-scene-encoder.ts`. A payload with `references` (records the
   * canvas holds) is not kept for respawns: a new canvas could not resolve them.
   */
  public syncCanvasScene(payload: Uint8Array, references = false): void {
    if (references) this.host.canvas.send('canvas.sync_scene', { payload });
    else this.host.canvas.post('canvas.sync_scene', { payload });
  }

  /** Position-only record changes of the editor canvas scene (`takeMoves`); not kept for respawns. */
  public moveCanvasScene(payload: Uint8Array): void {
    this.host.canvas.send('canvas.move_scene', { payload });
  }

  /**
   * Changed records of the editor canvas scene (`canvas-scene-encoder.ts`
   * `update`), applied on top of the last complete payload. Not kept for
   * respawns: a new canvas gets the complete payload from the editor.
   */
  public patchCanvasScene(patch: Uint8Array): void {
    this.host.canvas.send('canvas.patch_scene', { payload: patch });
  }

  public setCanvasCamera(x: number, y: number, scale: number): void {
    this.host.canvas.post('canvas.set_camera', { cameraX: x, cameraY: y, cameraScale: scale });
  }

  public setCanvasViewport(w: number, h: number): void {
    this.host.canvas.post('canvas.set_viewport', { viewportW: w, viewportH: h });
  }

  public setCanvasWorld(w: number, h: number): void {
    this.host.canvas.post('canvas.set_world', { worldW: w, worldH: h });
  }

  /** View face of the editor canvas (`VIEW_FACE_ID`; side faces draw a ground line). */
  public setCanvasFace(faceId: number): void {
    this.host.canvas.post('canvas.set_face', { faceId });
  }

  public setCanvasMarquee(active: boolean, sx: number, sy: number, ex: number, ey: number): void {
    this.host.canvas.post('canvas.set_marquee', {
      marqueeActive: active, marqueeSx: sx, marqueeSy: sy, marqueeEx: ex, marqueeEy: ey,
    });
  }

  /**
   * Selection change of the editor canvas by record key (`selectionDelta`).
   * Not kept for respawns: a new canvas gets the whole selection (`reset`).
   */
  public setCanvasSelectedKeys(added: Uint32Array, removed: Uint32Array, reset: boolean): void {
    this.host.canvas.send('canvas.set_selected_keys', { added, removed, reset });
  }

  public setCanvasRemoteSelections(json: string): void {
    this.host.canvas.post('canvas.set_remote_selections', { json });
  }

  /** Member mode outlines: JSON `{ members: id[], dimmed: id[] }` (empty lists = off). */
  public setCanvasEffectFocus(json: string): void {
    this.host.canvas.post('canvas.set_effect_focus', { json });
  }

  /**
   * Captures the editor canvas as a PNG blob — used by the agent
   * `screenshot` tool. Rejects after `timeoutMs` or without a canvas.
   */
  public captureCanvas(timeoutMs = 3_000): Promise<Blob> {
    return this.host.canvas.capture(timeoutMs);
  }

  // ── Modifier list ─────────────────────────────

  /** Replaces the modifier list in place (keeps the reactive array identity). */
  public setModifiers(list: ModifierInstance[]): void {
    this.modifiers.splice(0, this.modifiers.length, ...list);
  }
}
