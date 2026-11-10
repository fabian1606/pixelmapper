/**
 * `EngineHost` — the platform capability `engine` (ADR 0005 D4, ADR 0003 D7).
 *
 * One contract, two hosts: the web host runs `rs-engine-core` as WASM in a
 * Web Worker (`WorkerEngineHost`), the desktop host runs it natively in
 * `src-tauri` (`TauriEngineHost`, P5). Host code gets the host from `#platform`
 * (`createEngineHost()`); feature code talks to the `EffectEngine` facade
 * and never branches on the target.
 *
 * Two outputs leave a host:
 * - **Previews** (`onPreview`, D3): final DMX + clock + signature tuples,
 *   coalesced to display rate (latest wins; a busy main thread drops them,
 *   nothing queues). All UI readers use them.
 * - **Legacy frames** (`onLegacyFrame`): every rendered frame, for
 *   connectors without a running output sink (`sendFrame` / `onEngineState`;
 *   desktop: fed from previews, one per engine frame while the UI keeps up). Kept
 *   at full rate only until P3 moves sink connectors into the host; after
 *   that legacy connectors read previews and this path is removed (P7).
 *
 * Real-time output goes to sinks (`setSinks`, D2), which the host executes
 * itself — no JavaScript on the UI thread in the frame path.
 */
import type { OutputSinkEvent, OutputSinkSpec } from '@pixelmapper/extension-api';
import type { SignatureFrame } from '~/utils/extensions/live-hub';
import type { EngineFailure } from './engine-abi';

// ── Frames and previews ───────────────────────────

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

/** One preview (D3): the latest final frame, at most one per display frame. */
export interface EnginePreview {
  /** Final DMX of all universes (owned by the receiver, never modified). */
  dmx: Uint8Array;
  /** Engine clock of the frame, ms since the epoch. */
  elapsedMs: number;
  /** Tempo layers of the frame. */
  clock: FrameClock;
  /** Requested signature tuples (live values), when any are requested. */
  signatures?: SignatureFrame;
}

/** One rendered frame on the legacy full-rate path (P2 only, see file comment). */
export interface EngineLegacyFrame {
  /** Final DMX of all universes (owned by the receiver, never modified). */
  dmx: Uint8Array;
  /** Engine clock of the frame, ms since the epoch. */
  elapsedMs: number;
}

// ── Sinks ─────────────────────────────────────────

/** A connector's output sink as handed to the host (`OutputRouter`). */
export interface SinkAssignment {
  connectorId: string;
  spec: OutputSinkSpec;
}

// ── Events ────────────────────────────────────────

/** Events reported by the host's plugin runtime. */
export type PluginEvent =
  | { type: 'plugin-error'; instance: number; hash: string; message: string; reason: string }
  | { type: 'plugin-log'; hash: string; message: string };

/**
 * Everything a host reports besides previews:
 * - plugin errors / logs of the modifier runtime,
 * - `engine.failed`: fatal (no rendering) or non-fatal engine failures,
 * - `engine.respawned`: the host restarted a hung engine and replayed its
 *   state; `suspended` = plugin hashes it disabled (canvas re-transfers),
 * - `sink.error` / `sink.stats` of running output sinks.
 */
export type EngineEvent =
  | PluginEvent
  | { type: 'engine.failed'; failure: EngineFailure }
  | { type: 'engine.respawned'; suspended: string[] }
  | OutputSinkEvent;

// ── Contract ──────────────────────────────────────

/** Editor canvas drawn by the host (web: `OffscreenCanvas` in the worker). */
export interface EngineCanvasHost {
  /** Transfers an `OffscreenCanvas` (again after each respawn) and replays the canvas state. */
  init(offscreen: OffscreenCanvas): void;
  /**
   * Sends one canvas message (`canvas.resize`, `canvas.set_camera`, …);
   * the host keeps the latest payload per type for respawns.
   */
  post(type: string, payload: Record<string, unknown>): void;
  /** Captures the editor canvas as PNG (agent `screenshot`); rejects after `timeoutMs`. */
  capture(timeoutMs?: number): Promise<Blob>;
}

/** The engine capability (see file comment). */
export interface EngineHost {
  /** Resolves when the (first) engine is ready to take packets. */
  readonly ready: Promise<void>;

  // Packets (cached by the host and replayed after a respawn)
  /** Binary packet payload (layout, channels, intensity, overrides, highlight, …; header stripped). */
  dispatch(packetType: number, payload: Uint8Array): void;
  /** Modifiers packet (0x16 payload) with its plugin table (hashes in instance order). */
  syncModifiers(packet: Uint8Array, plugins: string[]): void;
  /** Effects packet (0x17 payload, header stripped). */
  syncEffects(payload: Uint8Array): void;
  /** Starts from an empty engine (project switch); clears the packet cache. */
  reset(): void;

  // Plugins (modifier content plugins, ADR 0001 §6)
  /** Loads a plugin module (idempotent per hash). */
  loadPlugin(hash: string, wasm: Uint8Array): void;
  unloadPlugin(hash: string): void;
  hasPlugin(hash: string): boolean;
  /** Re-enables plugins suspended after a respawn. */
  resumePlugins(hashes: string[]): void;
  /** Plugins that stay active after a stall (built-ins); others are suspended. */
  isTrustedPlugin: (hash: string) => boolean;

  // Clock
  /** Base tempo (the music); the speed multiplier is applied in the engine. */
  setBpm(bpm: number): void;
  /** Speed multiplier; switches on the next common beat. */
  setSpeed(speed: number): void;
  /** Shared clock epoch (wall-clock ms); restarts the beat clock. */
  setEpoch(epoch: number): void;
  /** Nudges the beat grid onto a tap at `tapMs` (wall clock). */
  alignBeat(tapMs: number): void;

  // Outputs
  /** Real-time output sinks (D2); replaces the previous set. */
  setSinks(sinks: readonly SinkAssignment[]): void;
  /**
   * True when this host executes `spec` (desktop: `artnet` over the
   * built-in bridge, P5). Connectors whose sink is not supported stay on
   * the legacy path. Optional; absent = the host runs no sinks.
   */
  supportsSink?(spec: OutputSinkSpec): boolean;
  /** Live-value signature requests: flat (group index, signature id) pairs, echoed with `generation`. */
  requestSignatures(flat: Uint32Array, generation: number): void;
  /** Subscribes to previews (D3); returns the unsubscribe function. */
  onPreview(cb: (preview: EnginePreview) => void): () => void;
  /** Subscribes to every rendered frame (legacy connectors, P2 only); returns the unsubscribe function. */
  onLegacyFrame(cb: (frame: EngineLegacyFrame) => void): () => void;
  /** Subscribes to host events; returns the unsubscribe function. */
  onEvent(cb: (event: EngineEvent) => void): () => void;

  /** Editor canvas. */
  readonly canvas: EngineCanvasHost;
}
