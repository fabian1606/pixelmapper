import { getHostApi } from './host';

/**
 * Output sinks (ADR 0005 D2, API 1.8; sink sockets API 1.10).
 *
 * A connector that wants real-time output describes **where** its data goes
 * instead of receiving `sendFrame` calls: `Connector.outputSink()` returns a
 * serializable `OutputSinkSpec`, the host hands all specs to the engine host,
 * and the engine host encodes and sends every frame without JavaScript on
 * the UI thread (web: the engine worker, desktop: the native engine).
 *
 * Control traffic (discovery, RDM, configuration, firmware updates, logs,
 * status) stays in the connector. The specs only describe the per-frame data
 * path. Every field is plain JSON (structured-clone and IPC safe).
 *
 * Common rules for all specs:
 * - Universes are Pixelmapper universes (1-based, 512 slots each). Universes
 *   beyond the rendered frame are skipped, like on the legacy path.
 * - DMX indices are absolute and 0-based (address − 1 in the flat frame).
 * - A spec is re-read when the connector's `sinkRevision` changes; return
 *   `null` while there is nothing to send to (not connected, flashing, …).
 */

// ── Art-Net ─────────────────────────────────────────

/**
 * Destination of one Art-Net universe, as in the bridge contract's DMX
 * routes (`artnet-bridge-ws-protocol.md` §6): a port of a discovered node
 * (unicast to the node's current IP) or a fixed IP (manual targets).
 */
export type ArtNetSinkTarget =
  | { nodeId: string; portAddress: number }
  | { ip: string; portAddress: number };

/**
 * How the engine host reaches the Art-Net bridge. The bridge builds the
 * ArtDmx / ArtSync packets and limits the rate per node (RefreshRate,
 * keepalive); the sink only sends frame sets.
 */
export type ArtNetBridgeEndpoint =
  /** `pmnet-bridge serve` over WebSocket (browser). */
  | { transport: 'websocket'; url: string }
  /** The bridge built into the desktop app (`Platform.artnetBridge`). */
  | { transport: 'in-process' };

/** One routed universe of an Art-Net sink. */
export interface ArtNetSinkRoute {
  /** Pixelmapper universe whose 512 slots are sent. */
  universe: number;
  /** Where they go. */
  target: ArtNetSinkTarget;
}

/**
 * Art-Net through the bridge: every frame becomes one frame set (bridge
 * contract §7) with one entry per route, followed by ArtSync when `sync`.
 * Sinks of several connectors with the same `bridge` share one connection
 * and one frame set.
 */
export interface ArtNetSinkSpec {
  kind: 'artnet';
  bridge: ArtNetBridgeEndpoint;
  /** Routes in output order; a universe may appear several times (several ports). */
  routes: ArtNetSinkRoute[];
  /** Ask the bridge to send ArtSync after each frame set (frame-set flag bit 0). */
  sync: boolean;
}

// ── ESP over WebSocket ──────────────────────────────

/** Strip layout of one slot (`TYPE_STRIP_SLOTS`, `extensions/connector-esp/protocol.ts`). */
export interface EspStripLayout {
  /** GPIO pin of the data line. */
  pin: number;
  /** Chip type name, e.g. `WS2812B`. */
  chipType: string;
  ledCount: number;
  groupSize: number;
  ledsPerMeter: number;
}

/** One strip slot of a `ws-frames` sink: a contiguous DMX range sent as pixel bytes. */
export interface EspStripSlot {
  /** First absolute DMX index (0-based) of the strip's channels. */
  start: number;
  /** Number of channels (R,G,B(,W) per logical pixel). */
  count: number;
  /** Layout sent with `TYPE_STRIP_SLOTS` whenever the slot list changes. */
  layout: EspStripLayout;
}

/**
 * ESP32 strip node over WebSocket (`encoding: 'esp-pixels'`): the slot
 * layout (`TYPE_STRIP_SLOTS`) when the slot list changes or the socket
 * (re)opens, then per frame one `TYPE_PIXEL_FRAME` per slot (slot index =
 * array index).
 */
export interface WsFramesSinkSpec {
  kind: 'ws-frames';
  /** WebSocket URL of the node. */
  url: string;
  encoding: 'esp-pixels';
  slots: EspStripSlot[];
}

// ── ESP over serial ─────────────────────────────────

/**
 * USB serial DMX node (`encoding: 'esp-dmx'`): `TYPE_UNIVERSE_MAP` of
 * `universes` when it changes or the port (re)opens, then per frame one
 * `TYPE_DMX_FRAME` per entry of `universes`.
 */
export interface SerialEspDmxSinkSpec {
  kind: 'serial-esp';
  encoding: 'esp-dmx';
  /**
   * Opaque token of the serial connection the connector opened; changes on
   * every (re)open. The desktop engine host resolves a `native-serial:`
   * token to the native port (ADR 0005 P6); the web host runs no serial
   * sinks (O1), so such connectors stay on the legacy path there.
   */
  portToken: string;
  /** Universe per mapped output, in output order. */
  universes: number[];
}

/** Absolute DMX indices (0-based, −1 = channel missing) of a color fixture. */
export interface EspColorChannels {
  r: number;
  g: number;
  b: number;
  /** Dimmer; a missing dimmer sends full brightness (255). */
  dimmer: number;
}

/**
 * ESP-NOW USB bridge (`encoding: 'esp-color'`): one fixture's color as
 * `TYPE_COLOR_CMD` (r, g, b, dimmer) when it changes, and at least every
 * `heartbeatMs` so a freshly booted bridge follows a static look.
 */
export interface SerialEspColorSinkSpec {
  kind: 'serial-esp';
  encoding: 'esp-color';
  /** See `SerialEspDmxSinkSpec.portToken`. */
  portToken: string;
  channels: EspColorChannels;
  heartbeatMs: number;
}

// ── Spec union ──────────────────────────────────────

/** Serializable description of a real-time output; executed by the engine host. */
export type OutputSinkSpec =
  | ArtNetSinkSpec
  | WsFramesSinkSpec
  | SerialEspDmxSinkSpec
  | SerialEspColorSinkSpec;

/** Kinds of output sinks. */
export type OutputSinkKind = OutputSinkSpec['kind'];

// ── Sink status ─────────────────────────────────────

/**
 * A sink could not send (socket closed, port gone, bridge refused a route).
 * `fatal` = the sink stopped and needs a new spec; else it keeps retrying.
 */
export interface SinkErrorEvent {
  type: 'sink.error';
  connectorId: string;
  message: string;
  fatal: boolean;
  /** `Date.now()` of the error. */
  at: number;
}

/** Periodic sink statistics (about once per second while a sink runs). */
export interface SinkStatsEvent {
  type: 'sink.stats';
  connectorId: string;
  /** Frames sent per second over the last interval. */
  fps: number;
  /** Frames dropped (backpressure, not connected) since the previous stats event. */
  drops: number;
  /** `Date.now()` of the last successful send; 0 = nothing sent yet. */
  lastSendAt: number;
}

/** Status events of running sinks; the host maps them onto the connector's `status` and `logs`. */
export type OutputSinkEvent = SinkErrorEvent | SinkStatsEvent;

// ── Sink sockets (API 1.10) ──────────────────────────

/**
 * Callbacks of a sink socket. Called asynchronously, never from `open`.
 */
export interface SinkSocketHandlers {
  /** The socket is open; `send` may be used. */
  onOpen(): void;
  /** One message from the peer (text, or binary as bytes). */
  onMessage(data: string | Uint8Array): void;
  /**
   * The socket is gone (also when it never opened, or the engine host
   * restarted): the WebSocket close code, 1006 when there was none. Not
   * called after `close()`.
   */
  onClose(code: number, reason: string): void;
}

/**
 * Control side of a WebSocket that the engine host owns (ADR 0005 D5,
 * web: the engine worker). The connector keeps its control traffic
 * (handshake, commands, logs, version requests) and sends it through
 * here; the host sends the per-frame data of every sink whose URL equals
 * the socket's URL (`ArtNetSinkSpec.bridge.url`, `WsFramesSinkSpec.url`)
 * into the same socket, so the peer sees one client and the message order
 * of both stays the order of one socket.
 */
export interface SinkSocket {
  /** True between `onOpen` and the close. */
  readonly isOpen: boolean;
  /** Sends one message (control traffic; bytes are copied). May throw when the socket is gone. */
  send(data: string | Uint8Array): void;
  /**
   * Whether sink frames may flow into this socket now. False after open;
   * the connector sets it once its handshake is done (e.g. the Art-Net
   * bridge `hello`). The host resets it when the socket closes.
   */
  setReady(ready: boolean): void;
  /** Closes the socket. Idempotent; no handler runs afterwards. */
  close(): void;
}

/** Host service behind `sinkSockets` (API 1.10). */
export interface SinkSocketApi {
  /**
   * Opens a WebSocket to `url` in the engine host. One socket per URL: a
   * second `open` for the same URL closes the first. Returns null when the
   * engine host does not own sockets (native desktop host, tests, older hosts):
   * the connector then opens its WebSocket itself and stays on the legacy
   * output path for that URL.
   */
  open(url: string, handlers: SinkSocketHandlers): SinkSocket | null;
}

/**
 * Sockets owned by the engine host (API 1.10, ADR 0005 D5). Null-safe
 * outside the app: `open` returns null without a host or on hosts before
 * 1.10.
 *
 * @example
 * const socket = sinkSockets.open(url, { onOpen, onMessage, onClose })
 *   ?? openOwnWebSocket(url); // fallback: legacy path
 */
export const sinkSockets: SinkSocketApi = {
  open(url, handlers) {
    let host: ReturnType<typeof getHostApi>;
    try {
      host = getHostApi();
    }
    catch {
      return null;
    }
    return host.sinkSockets?.open(url, handlers) ?? null;
  },
};
