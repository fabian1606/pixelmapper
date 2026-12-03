# ADR 0005 — Real-Time Output Off the Main Thread, Native Engine

| | |
|---|---|
| **Status** | Accepted — implemented (2026-11-10) |
| **Date** | 2026-11-10 |
| **Deciders** | Fabian Rafreider |
| **Builds on** | [ADR 0003 — Platform Layer](0003-native-platform-layer.md) (this is the follow-up ADR its D7 and step 5 ask for), [ADR 0001](0001-extension-and-content-plugin-system.md) (connectors as extensions, content plugins) |

This ADR specifies how DMX output becomes independent of the UI thread: on the web, outputs run in the engine worker; in the desktop app, the engine and its outputs run natively in Rust. It also gives the step-by-step migration plan (§4), where every phase is shippable and measurable on its own.

Key words: **MUST** / **MUST NOT** = hard requirement, **SHOULD** = default unless there is a documented reason, **MAY** = optional.

---

## 1. Context (state before this ADR)

The engine already renders off the main thread: since `24f2847` ("performance improvement by multithreading") `rs-engine` runs as WASM in a Web Worker and draws the canvas into an `OffscreenCanvas`. **The output path was never moved.** Every frame still goes to the main thread:

```
worker tick (16 ms) ──postMessage──▶ main: engine.onFrame
                                       ├─ fader overrides + highlight (JS)
                                       ├─ connectionsStore.sendFrame → connectors → WS / Tauri IPC / serial
                                       ├─ liveHub.ingest, notifyEngineState
                                       └─ (UI reads outputBuffer)
```

Changes go to the engine on the main thread as well: `engine-store`'s `requestAnimationFrame` loop sends changed packets to the worker.

Consequences, measured in the desktop app on 2026-11-10 with an APC Mini mk2 and an Art-Net node:

| Symptom | Cause |
|---|---|
| The node showed 8–10 fps instead of 44 | WKWebView throttles a hidden window to roughly 110 ms per timer. Stopgap: `backgroundThrottling: "disabled"` in `tauri.conf.json`. |
| A pad press takes about 300 ms until light changes | The engine has the change after **15 ms**. The controller widget's watchers then block the main thread for **about 300 ms** (`findBoundPreset` resolves the whole section per pad per call, about 1000 times per press). No frame reaches a connector during that time. |
| Frame rate drops when toggling Blind quickly | Same mechanism: every toggle triggers the same watcher work. |
| LED feedback lags and some colors are wrong | LED messages queue behind the blocked thread (IPC 40–100 ms, queue up to 400 ms). Dedup caches treat LEDs as sent before the output is open, and are not cleared on replug. |

The comment on `engine.onFrame` ("Runs off the main-thread render loop — Vue cascade can't block it") is wrong. `onmessage` runs on the main thread.

Requirements:

1. Light output MUST keep its rate and latency regardless of UI load, window visibility or App Nap.
2. The web app stays a first-class target (ADR 0003 R1). It gets the same decoupling within browser limits.
3. Engine output MUST be identical on both targets. The same packets and plugins MUST produce the same DMX.

---

## 2. Decisions

### D1 — The engine produces the final output
Everything between render and wire moves into `rs-engine-core`: fader overrides (`overrideMap`) and the highlight layer (`applyHighlight`). Each gets its own binary packet type (`TYPE_OVERRIDES_BIN`, `TYPE_HIGHLIGHT_BIN`) following the binary protocol, and `ENGINE_ABI_VERSION` is bumped. The main thread MUST NOT modify output frames after this point. `outputBuffer` becomes a read-only preview.

### D2 — Connectors declare output sinks
A connector that wants real-time output describes **where** its data goes instead of receiving `sendFrame` calls. This is an additive change to the extension API (minor bump). The sketch below is the proposal; the built union (refined from the real connectors, see *Status P2*) is `OutputSinkSpec` in `packages/extension-api/src/output-sinks.ts`, documented in [connectors.md](../connectors.md#output-sinks-adr-0005-d2):

```ts
/** Serializable description of a real-time output; executed by the engine host. */
type OutputSinkSpec =
  | { kind: 'artnet'; target: string; ports: { port: number; universe: number }[]; maxHz?: number }
  | { kind: 'ws-frames'; url: string; universes: number[]; encoding: 'esp-dmx' }
  | { kind: 'serial-esp'; portToken: string; universes: number[] };

interface Connector {
  /** Real-time output of this instance, or null (= legacy sendFrame path). Re-read on `sinkRevision` change. */
  outputSink?(): OutputSinkSpec | null;
  sinkRevision?: Ref<number>;
}
```

- The host collects all specs and hands them to the engine host (D4). Sinks MUST encode and send without JavaScript in the frame path.
- Control traffic stays in the connector on the main thread: discovery, RDM, configuration, firmware updates, logs, status. It is not time-critical.
- Sinks report status and errors (`sink.error`, `sink.stats` with fps, drops and last-send time) back to the host, which maps them onto the connector's `status` and `logs`.
- `sendFrame` remains as the **legacy path** for connectors without a sink. These connectors get frames at preview rate (D3) and are documented as not real-time.
- *Added in P7:* the host tells a connector when its sink starts / stops running (`onSinkRunning`, API 1.11), so it releases legacy output state that keeps sending on its own (Art-Net bridge routes are refreshed every second) — one source per device across the hand-over.

### D3 — The UI gets previews, not frames
The engine host sends the UI one preview per display frame: final DMX, clock and signatures, coalesced to the latest value. Faders, `liveHub`, `notifyEngineState`, the live bus and legacy connectors all read the preview. If the main thread is busy, previews are dropped, not queued. Output is unaffected.

### D4 — `engine` capability: one contract, two hosts
`EffectEngine`'s public surface becomes the platform capability `engine` (ADR 0003 D7). Sketch; the built contract (plus plugin management, clock, canvas and sink sockets, see *Status P2* / *P3*) is `EngineHost` in `app/utils/engine/engine-host.ts`:

```ts
interface EngineHost {
  dispatch(type: number, payload: Uint8Array): void;   // layout, channels, intensity, overrides, highlight, …
  syncModifiers(packet: Uint8Array, plugins: PluginBlob[]): void;
  syncEffects(packet: Uint8Array): void;
  setSinks(specs: { connectorId: string; spec: OutputSinkSpec }[]): void;
  requestSignatures(flat: Uint32Array, generation: number): void;
  onPreview(cb: (p: EnginePreview) => void): () => void;
  onEvent(cb: (e: EngineEvent) => void): () => void;  // plugin-error, sink.error, sink.stats, engine.failed
}
```

- **Web host:** the existing worker (`engine-worker.ts`), extended with sinks (D5).
- **Desktop host:** `rs-engine-core` compiled natively into `src-tauri`. Packets go over raw IPC bodies (like `midi_send`), previews and events over a Tauri `Channel`.
- Host code imports the host through `#platform`. Feature code never branches on the target.

### D5 — Web: sinks run in the engine worker
- **Art-Net:** the worker owns the bridge WebSocket (`pmnet-bridge serve`) and sends frame sets directly. The main-thread `WsBridgeBackend` talks to the bridge through a `BridgeTransport` that relays control messages over a `MessagePort` to the worker (`worker-relay-transport.ts`, next to `websocket-transport.ts` / `in-process-transport.ts`). The bridge sees one client, so the message order (`dmxRoutes` before the next frame set) stays within one socket.
- **ESP over WebSocket** (`ws-strip`, ESP-NOW bridge): the worker opens the socket and encodes `dmxFrame` / `universeMap`.
- **ESP over Web Serial:** opening the port needs a user gesture on the main thread. The main thread opens it and transfers `port.writable` to the worker (transferable streams). Other writes such as version requests and OTA then go through the worker. Reading stays on the main thread. *Open point O1*. **Resolved (P3): not done this way** — a transferred writable still writes on the main thread (see O1); web serial stays on the legacy path.
- The worker's `setInterval(16)` stays the clock. It is not throttled in a visible tab, but a hidden tab is still limited. This is an accepted browser limit, documented in the UI.

### D6 — Desktop: native engine thread and native sinks
- A dedicated engine thread with deadline scheduling: absolute next-frame time, `sleep` until shortly before, then a short spin. It does not use JS timers.
- `NSProcessInfo.beginActivity(.userInitiated | .latencyCritical)` while at least one sink is active, so App Nap does not throttle the process. After that, `backgroundThrottling: "disabled"` is only needed for UI smoothness, not for output (P7 decision: kept, see *Status P7*).
- **Art-Net sink:** calls the bridge core of `pmnet-bridge` directly. It already runs in-process in `src-tauri/src/artnet.rs`, including `DmxRouter` (RefreshRate limiting, 1 s keepalive).
- **Serial sink:** native `serialport` (ADR 0003 step 3, done: the sink writes through `SerialPorts::writer_by_token(portToken)` / `SerialWriter::write_all` of `src-tauri/src/serial.rs`, sharing the port the connector opened), with the same ESP protocol encoding as `extensions/connector-esp/protocol.ts`, ported to Rust and tested against the TS encoder.
- **Canvas:** `rs-engine-canvas` stays in the webview worker and is fed by previews instead of the engine directly.

### D7 — Native `ModifierRuntime` with wasmtime
Modifiers are content plugins (budget-instrumented AssemblyScript WASM). Natively, a `WasmtimeRuntime` implements the existing `ModifierRuntime` trait (`prepare` / `render` / `release`). It uses the same imports (`env.memory`, `env.abort`, `pm.budget`, `pm.log`), the same budget semantics (trap, then disable the instance and emit `plugin-error`) and the same memory cap (256 pages, via `ResourceLimiter`). Plugin bytes come with `syncModifiers` as before.

### D8 — The input path stays in JS but leaves rAF
Controller input (MIDI, button runtime, sections, presets) stays in TypeScript. Moving it is not part of this ADR. Two requirements keep it fast:
- Packet dispatch MUST NOT depend on `requestAnimationFrame`. A change dispatches in the same task, coalesced in a microtask. rAF is throttled when the window is hidden and blocked by long tasks.
- The main thread SHOULD have no long tasks over 50 ms on an input path. A dev-only long-task monitor (`PerformanceObserver('longtask')`) logs offenders, with the triggering watcher where possible.

### D9 — Parity is tested, not assumed
- Golden-frame tests run the same packet sequence with the same plugins in the WASM build (vitest) and the native build (`cargo test`). Their DMX MUST match byte for byte, over N frames with a fixed clock.
- Sink encoders (ArtDmx, ESP `dmxFrame`) have their own tests against the existing TS encoders.

---

## 3. Target architecture

```
                  main thread (UI)                         engine host
                ┌──────────────────────┐   packets   ┌────────────────────────────┐
 MIDI / UI ───▶ │ stores, live-ops,    │ ──────────▶ │ rs-engine-core             │
                │ packet builders      │   sinks     │  render → overrides →      │
                │ connectors (control) │ ──────────▶ │  highlight → final DMX     │──▶ sinks ──▶ Art-Net / ESP
                │                      │ ◀────────── │                            │
                └──────────────────────┘  previews   └────────────────────────────┘
                                          + events     web: engine worker
                                          (≤ display   desktop: native thread (Rust)
                                           rate)
```

---

## 4. Migration plan

Each phase ships separately, keeps both targets working and has an exit criterion measured in the running app. The measurement is press-to-first-sent-frame and the longest main-thread gap, measured with temporary `[DEBUG-midi]` probes (2026-11-10, removed in P7); the dev-only long-task monitor (D8) stays as the permanent probe.

| Phase | Content | Target | Exit criterion |
|---|---|---|---|
| **P0** | **Widget hot path + LED correctness.** `LiveControllerTwinWidget`: resolve bound slots once per change (`computed` map controlId → slot, a section is resolved once), combine the pressed/runtime repaints into one coalesced pass, cache child lookups. LEDs: resend all on driver status `connected`; clear `lastLedState` and the driver's `lastFeedback` on unplug/connect; only mark an LED as sent once the output exists. | both | Press → first frame < 30 ms; main gap < 50 ms; LED colors right after start and replug |
| **P1** | **Engine finalizes output (D1) + rAF-free dispatch (D8).** Overrides/highlight packets in `rs-engine-core` + `bin_protocol`, ABI bump; `onFrame` becomes a pure consumer; dispatch in a microtask; long-task monitor; fix the wrong `onFrame` comment. | both | Golden test for overrides/highlight; fader + highlight behave as before |
| **P2** | **Sink contract + `EngineHost` (D2, D3, D4).** Extension API minor bump (`outputSink`, `sinkRevision`); host `OutputRouter` collects specs → `engine.setSinks`; `EffectEngine` refactored behind `EngineHost` (web host = worker, unchanged behaviour); previews coalesced to display rate; `liveHub`/faders/live bus on previews. Legacy `sendFrame` still fed per frame in this phase. | both | No behaviour change; typecheck incl. `typecheck:extensions` |
| **P3** | **Web sinks in the worker (D5).** Art-Net via `worker-relay-transport` + worker-owned WebSocket; ESP WS sinks; Serial via transferred writable (after O1); `connector-artnet` / `connector-esp` implement `outputSink()`; legacy path now at preview rate. | web | Art-Net node at 44 fps while the main thread is blocked artificially (500 ms busy loop) |
| **P4** | **Native `ModifierRuntime` (D7).** `WasmtimeRuntime` behind a cargo feature `native-runtime` in `rs-engine-core`; golden parity tests (D9) for all bundled plugins; budget/trap/memory tests. | native (lib) | `cargo test` parity green for all bundled modifiers |
| **P5** | **Native engine host (D4, D6).** `src-tauri/src/engine/`: engine thread, deadline timer, App Nap activity, commands `engine_dispatch` / `engine_sync_*` / `engine_set_sinks` (raw IPC), preview + event `Channel`; `app/platform/tauri/engine.ts`; native Art-Net sink on the in-process bridge core; canvas fed by previews. The WASM worker is no longer started in the desktop app. | desktop | Art-Net 44 fps with the window hidden *and* the main thread blocked; parity of a recorded session WASM ↔ native |
| **P6** | **Native serial sink** (together with ADR 0003 step 3 serial) and native WS-frames sink, if ESP-over-WS is still in use. | desktop | ESP strip at full rate under UI load |
| **P7** | **Cleanup.** Remove the `sendFrame` per-frame path for sink connectors, decide whether to keep `backgroundThrottling: "disabled"` (UI only), update `engine.md`, `connectors.md`, `binary-protocol.md`, `architecture.md`, ADR 0003 status. | both | Docs updated; no dead code paths |

**Status P0 (2026-11-10): done** in code and tests: page-wide section bindings resolved once per change (`resolvePageBindings` / `usePageBindings`, also used by canvas buttons), twin helpers in `use-twin-pad-state.ts` with id maps, one microtask-coalesced repaint per tick, label re-wrap only on text change, LED cache that only records real sends and resends on `connected`, APC driver cache cleared on connect/unplug and only filled after a successful write. Benchmark (vitest, 72 buttons, 4 sections): one full repaint ~290–340 ms before → ~1–4 ms after. The exit criterion (press → first frame < 30 ms, main gap < 50 ms, LED colors after start/replug) still has to be measured in the desktop app with the APC.

**Status P1 (2026-11-10, branch `rt/p1-engine-output`): implemented.** `rs-engine-core` applies fader overrides (`TYPE_OVERRIDES_BIN` 0x19: `u32 count; { u32 dmxIndex; u8 value }`) and the highlight (`TYPE_HIGHLIGHT_BIN` 0x1A: `f32 halfPeriodMs; u32 count; { u32 dmxIndex; u8 on; u8 off }`) after the range remap (`output_layers.rs`), ABI 10. The highlight blink uses the host wall clock (`WasmEngine.set_wall_clock(Date.now())` before each render) rather than the engine clock, so its phase equals the former `highlightPhaseOn(Date.now())` and keeps ms precision with old clock epochs. `onFrame` is a pure consumer (comment fixed). Dispatch runs in a microtask coalesced per task, triggered by sync watchers on all packet inputs; `flushEngineOutput()` keeps its leading + trailing throttle on a `setTimeout` window instead of rAF. Dev-only long-task monitor in `plugins/long-task-monitor.client.ts` (`longtask` observer, timer-gap probe on WebKit). Golden tests: `output_layers_tests.rs` + `output-layers.test.ts` on shared vectors, and the WASM output with overrides + highlight equals the former JS path frame by frame. Side effect: the 2D editor canvas (drawn from the same engine view) now also shows overrides and the highlight blink.

**Status P2 (2026-11-10, branch `rt/p2-sink-contract`): implemented.** *Sink contract:* `packages/extension-api/src/output-sinks.ts`, API 1.8.0. The spec union was refined from the real connectors: `artnet` = `{ bridge: { transport: 'websocket', url } | { transport: 'in-process' }, routes: { universe, target: { nodeId, portAddress } | { ip, portAddress } }[], sync }` (the bridge's DMX routes, no `maxHz`: the bridge limits per node); `ws-frames` = `{ url, encoding: 'esp-pixels', slots: { start, count, layout }[] }` (strip nodes send pixel frames, not universes); `serial-esp` has two encodings, `esp-dmx` `{ portToken, universes }` and `esp-color` `{ portToken, channels: { r, g, b, dimmer }, heartbeatMs }` (the ESP-NOW bridge is a serial device, not WebSocket). `portToken` = `<connector id>#<open count>`. Events `sink.error` `{ connectorId, message, fatal, at }`, `sink.stats` `{ connectorId, fps, drops, lastSendAt }`. `ConnectorBase` has `sinkRevision`, a `null` `outputSink()` and `bumpSinkRevision()` (also bumped on mapping changes); `connector-artnet` 2.2.0 and `connector-esp` 1.2.0 implement `outputSink()` and require `^1.8.0`. *Host:* `OutputRouter` (`app/utils/engine/output-router.ts`) collects specs on `sinkRevision` / connector-set / reactive changes and calls `setSinks` only for changed sets; the event mapping (`applySinkEvent`) is implemented and tested but idle, since the worker only stores the sinks. *`EngineHost`* (`app/utils/engine/engine-host.ts`): the D4 sketch plus what the store uses — `ready`, `reset`, plugin management (`loadPlugin`, `unloadPlugin`, `hasPlugin`, `resumePlugins`, `isTrustedPlugin`; plugin bytes stay separate from `syncModifiers`, which takes hashes), clock (`setBpm`, `setSpeed`, `setEpoch`, `alignBeat`), `canvas` (`init`, `post`, `capture`), and `onLegacyFrame`; events add `engine.respawned`. Web host `WorkerEngineHost`, selected by `createEngineHost()` from `#platform` (Tauri re-exports it); `EffectEngine` is the UI facade over it. *Previews:* the worker posts every frame on the legacy path (`frame` → `sendFrame` and `notifyEngineState`, which carries the output of `ws-strip` / ESP-NOW) and previews (`preview` → faders, live hub, agent screenshots, clock) paced by a main-thread ack (a frame skipped while waiting is posted on the ack, newest wins) with a jitter-tolerant 10 ms cap (`PreviewThrottle`); rAF was rejected because it stops in hidden windows. P3 keeps this pacing and turns the legacy path into a preview consumer. Measured in headless Chromium (`dev:nuxt`): 62 legacy frames/s and 62 previews/s when idle; after a 500 ms main-thread block, 38 legacy frames (31 of them the queued backlog) but only 8 previews in the next 100 ms (one coalesced, then the normal rate); a fader override reaches both paths; a connector with a sink reaches `setSinks` and its removal sends an empty set; `engine.failure` stays null.

**Status P3 (2026-11-10, branch `rt/p3-web-sinks`): done (web).** *Worker sinks:* `app/utils/engine/sinks/` — `SinkRuntime` runs the supported sinks for every rendered frame inside the worker tick (before the canvas draw), drivers per kind + socket URL: `ArtNetDriver` (all `artnet` sinks of one bridge URL → one frame set per frame, own `dmxRoutes` table with command ids from `0x80000000`, results intercepted, invalid/broadcast targets kept out, rejection → non-fatal `sink.error`) and `WsFramesDriver` (strip slots on change / ready, pixel frames per slot); encoders `frame-set.ts` / `esp-encoding.ts` parity-tested against the connectors' encoders (D9). No sink ever blocks: no socket / not ready / `bufferedAmount` > 256 KiB → drop + count; `sink.stats` per connector once per second. `supportsSink` (`sinks/support.ts`): `artnet` over a WebSocket bridge and `ws-frames`; not `serial-esp` (O1) or the in-process bridge. *Sockets + relays (D5):* extension API **1.10.0** `sinkSockets.open(url, handlers)` — the worker owns the WebSocket (`RelaySocket`), the connector's control side is a `MessagePort` (`app/utils/engine/sink-socket-relay.ts`, `socket.open` message); control traffic is relayed both ways, sink frames go into the same socket after the connector's `setReady(true)`, so the peer sees one client and the order `dmxRoutes` → frame sets holds. Chosen over the sink spec's bridge endpoint because the connector already has to drive the socket (handshake, discovery, RDM); `null` where the host owns no sockets → own WebSocket + legacy path. `connector-artnet` 2.3.0: `bridge/worker-relay-transport.ts` (`BridgeTransport` with `ownsDmx` — the backend sends no routes/frame sets — and `markReady()` after `hello`); the desktop in-process transport is unchanged. `connector-esp` 1.4.0: `node-socket.ts` (relayed or direct), slots re-read every 500 ms while relayed. *Legacy path:* the full-rate `frame` message and `EngineHost.onLegacyFrame` are removed; connectors without a running sink (`OutputRouter.running()`) get `sendFrame` / `onEngineState` once per preview (web: the serial connectors, direct-mode strip nodes, third-party connectors). *Watchdog:* any worker message is a heartbeat, plus a worker `heartbeat` every 250 ms; a check that ran more than the timeout late (blocked main thread) only re-baselines; a respawn replays the sinks and reports every relay closed (1006), so connectors reconnect to the new worker. *Hidden tab:* documented in `engine.md` (no existing UI place for such hints). *Measured* (exit criterion; headless Chromium, `dev:nuxt`, real `pmnet-bridge serve` + `pmnet sim` behind a UDP relay counting ArtDmx; Art-Net connector added through the app's own modules): P2 legacy path 41 ArtDmx/s idle, **3.6–4.0/s** with repeated 500 ms main-thread busy loops (gaps ~500 ms); P3 worker sink 41/s idle, **40.8–41.2/s** blocked, max gap 37 ms, no gap > 100 ms (the bridge's 44 Hz cap on a 16 ms tick gives 41). Tests: `sinks/sink-runtime.test.ts` (relay round trip, routes, merge, backpressure, stats, errors, close paths), `esp-encoding.test.ts`, `ws-frames-driver.test.ts`, `worker-relay-transport.test.ts`, `ws-strip-connector.test.ts`, watchdog; opt-in e2e `extensions/connector-artnet/e2e/worker-sinks.e2e.test.ts` (real bridge + sim: handshake/discovery through the relay, 41 ArtDmx/s from the runtime). Open: ESP strip node through the worker not verified with hardware; the native desktop host (P5b) should implement `supportsSink` (`isNativeSinkSpec`) and leave `openSinkSocket` out.

**Status P4 (2026-11-10): done.** `rs-engine/core/src/runtime_wasmtime/` (feature `native-runtime`, wasmtime 47 with `cranelift` + `runtime` + `std`, non-wasm32 only; the WASM build is unchanged, same `rs_engine_core_bg.wasm` size). Host API: `WasmtimeRuntime` (`Clone` handle) with `sync_plugins(&[PluginBlob])`, `load` / `unload` / `set_table` / `set_suspended`, `set_event_sink(RuntimeEvent)`; compile cache keyed by content hash (O3). Same imports, budget, 256-page cap (`ResourceLimiter`) and failure semantics as `WorkerPluginBridge`, plus epoch interruption as a runaway guard. Parity: golden fixtures from the WASM engine (`bun run gen:parity`, `app/utils/engine/parity-fixtures.test.ts`) for all six built-ins (one scenario each + a stack scenario, 120 frames each) replay byte for byte in `cargo test --features native-runtime` (`tests/parity.rs`). See `architecture/engine.md` → *Native plugin runtime*.

**Status P5 (2026-11-10, branches `rt/p5-native-engine` + `rt/p5b-tauri-glue`): done (exit criterion met; recorded-session parity WASM ↔ native is covered by the P4/P5a fixture tests, not by a recorded live session).** `src-tauri/src/engine/`: `EngineCore` replicates the worker's message handling and tick on `EffectEngine` + `WasmtimeRuntime`; one engine thread with absolute 16 ms deadlines (sleep + 1.5 ms spin), user-interactive QoS + Mach time-constraint policy, and the App Nap activity (`UserInitiated | LatencyCritical`) while sinks run; commands `engine_subscribe` / `engine_dispatch` / `engine_sync_modifiers` / `engine_sync_effects` / `engine_load_plugin` / `engine_set_sinks` / `engine_request_signatures` / `engine_reset` / clock and plugin commands (raw IPC bodies, parameters in headers); previews as binary `ArrayBuffer`s and events as JSON over one `Channel`, paced by acks (10 ms cap, 2 in flight, 1 s lost-ack timeout); panics caught per frame, engine rebuilt from a replay cache. Native Art-Net sink: one session on the in-process bridge core for all `artnet` specs with `transport: 'in-process'`, same route addressing as the TS connector, latest-wins hand-over to a Tokio task. Plugins compile off the engine thread (`WasmtimeRuntime::compile`). Measured: frame interval p99 16.00 ms (max 16.003 ms) under load; ArtDmx at the simulated node 42–42.3/s idle and under a command flood, no JS involved; all parity fixture frames identical. *TS host (P5b):* `TauriEngineHost` (`app/platform/tauri/engine.ts`) is the desktop `createEngineHost()`, so the WASM engine worker no longer starts in the app: an ordered command lane over the `engine_*` commands (Tauri runs async commands concurrently), ABI handshake on `engine_subscribe`, binary preview decoding with acks after the consumers ran, events forwarded, only `isNativeSinkSpec` sinks sent natively (`supportsSink` → `OutputRouter.running()` takes those connectors off the legacy path, the rest stays legacy), reset to a fresh engine on every page load; the editor canvas is `rs-engine-canvas` in its own webview worker, drawn once per preview. *Measured in the running app* (debug, manual Art-Net target on loopback): 41.5–41.7 ArtDmx/s visible, hidden, with a 10 s main-thread block, and hidden + blocked (max gap 54 ms); no legacy `sendFrame` for the sink connector; `engine_timing` p99 16.00 ms, max 16.002 ms, 0 overruns. See `architecture/engine.md` → *Native engine host* / *TypeScript host*.

**Status P6 (2026-11-10, branch `rt/p6b-native-sinks`): native `serial-esp` done, `ws-frames` stays legacy on desktop.** `src-tauri/src/engine/sinks/`: `esp_protocol.rs` (byte-exact port of `protocol.ts` and of the legacy per-frame logic of `EspSerialConnector.sendFrame` / `EspNowBridgeConnector.onEngineState`; golden vectors `esp_vectors.json` generated from the TS connectors by `extensions/connector-esp/sink-vectors.test.ts`), `serial_port_writer.rs` (one writer thread per port, one-entry latest-wins slot, universe-map state kept in the thread so drops never lose a map, `Closed` → fatal `sink.error`, other write errors non-fatal once per streak, removal never joins), `serial_esp.rs` (spec parsing for `esp-dmx` / `esp-color`, token resolution, in-place updates per token). *Port token:* additive API 1.9 `SerialConnection.portToken`; the Tauri serial API sets it to `native-serial:<handle>`, `SerialPortConnector` prefers it over `<id>#<n>`, `SerialPorts::writer_by_token` resolves it (handles are never reused, so tokens stay per-open; a stale or web token → fatal `sink.error`). The native kinds are `NATIVE_SINK_KINDS` in `sinks/mod.rs` = `artnet/in-process`, `serial-esp/esp-dmx`, `serial-esp/esp-color`, mirrored for P5b by `app/platform/tauri/native-sinks.ts` (`isNativeSinkSpec`, also requires a `native-serial:` token; a test keeps the mirror in sync). App Nap activity and `sink.stats` include the serial sinks while their port is alive. Measured over a pty (`tests/serial_e2e.rs`): 62.6 DMX frames/s idle, 62.3/s with ~17 000 engine commands/s plus a connector write to the same port every ms; no interleaved bytes, 0 drops. *`ws-frames`:* not native — the `pio-ws` firmware feeds every WebSocket client into one shared byte ring and parser and resets it on any client's disconnect, so a second (native) client beside the connector's socket could corrupt frames; it stays on the legacy path on desktop (fatal `sink.error` if handed over). Open: the exit criterion with a physical ESP strip/node under UI load; native `ws-frames` would need a dedicated data client on the node or the connector handing its socket to the engine.

**Status P7 (2026-11-10, branch `rt/p7-cleanup`): done.** *Removed:* the temporary `[DEBUG-midi]` probes (twin widget, Tauri MIDI, worker host; the widget test now counts coalesced repaint passes), the flicker debug plugin with its `/__debug-flk1` server route, `EffectEngine.render()` / `addModifier()`, the router's unused `stats` / `current()`, a dead watch on the `markRaw` engine, stale render-loop / `onFrame` comments. The Tauri `#platform` entry no longer spreads `createWebPlatform()` (every capability is native anyway); importing `../web` pulled in `worker-engine-host.ts`, so the WASM engine-worker chunk was emitted into the desktop bundle although it never starts there. *Hand-over:* extension API 1.11 `Connector.onSinkRunning(running)` (`ConnectorBase.sinkRunning`), called by `OutputRouter` after `setSinks` for connectors entering / leaving `running()`. `connector-artnet` 2.4.0 remembers the targets its legacy `sendFrame` used and releases them (`ArtNetBackend.releaseDmx` → reduced `dmxRoutes` on its own bridge session) when the sink runs or the connector is removed — before, the bridge kept refreshing that stale frame every second next to the native sink (second source at the node). The other direction: the native host re-sends the reduced table per removed connector and closes its session with the last spec (tested), and the worker's `ArtNetDriver` now empties the bridge table when the last sink of a bridge goes (the relay socket stays open for control, so the routes used to keep refreshing). The legacy Art-Net path itself stays: it is the fallback while no sink runs and the TS reference for the sink encoders' parity tests. *ESP-NOW bridge:* `connector-esp` 1.5.0 re-reads the fixture layout on a 500 ms timer while its sink runs (`onEngineState`, where the re-read lived, is skipped then). *`backgroundThrottling: "disabled"`:* kept. Output no longer needs it (41.7 ArtDmx/s hidden, P5b), but controller input (MIDI → button runtime → packets, D8) and LED feedback, the preview consumers and the desktop legacy connectors (`ws-frames`) still run in the webview, and a throttled hidden window (~110 ms timers) would delay a pad press while the app is behind other software ([connectors.md](../connectors.md#art-net-devices-extensionsconnector-artnet-plan-m5m7)). Open: the P0 exit criterion with the APC Mini in the desktop app and a physical ESP strip / node under UI load (P3, P6) have not been measured on hardware.

Order rationale: P0 helps immediately and is needed in any case, because a native engine does not make the UI or LED feedback faster (input stays in JS, D8). P1 and P2 are prerequisites for both hosts and change no behaviour, so they are low risk. P3 and P4 are independent of each other and can run in parallel. P5 needs P2 and P4.

**Web first.** The architectural work (D1–D5) lives in phases P1–P3 and benefits the web on its own. After P3, web output no longer touches the main thread. The desktop phases (P4–P6) then only swap the engine host behind the same `EngineHost` and sink contracts. They add no second architecture. If P3 is done before P4, the web never lags behind the desktop app in output timing. The one remaining difference is browser policy for hidden tabs, which no architecture can avoid.

---

## 5. Open points

- **O1 — Web Serial in the worker.** Can a transferred `port.writable` be used reliably while the main thread keeps `readable`, including OTA? If not, Serial stays on the legacy path on the web (documented). **Resolved (P3, 2026-11-10): no.** Per the WHATWG Streams transfer steps the sending realm pipes the cross-realm stream into the original stream (`ReadableStreamPipeTo` in the original realm), so the serial sink's `write()` keeps running on the main thread's event loop; Chromium's serial writable is created without a transfer optimizer (`serial_port.cc`, `CreateWithCountQueueingStrategy` without `WritableStreamTransferringOptimizer`). Measured in headless Chromium 151 (main-thread `WritableStream` transferred to a worker writing every 16 ms, main thread blocked 3 × 500 ms): worker writes ≤ 20 ms apart, sink writes stalled for each block (max gap 517 ms) and then burst. After the transfer the main thread cannot write any more (`locked`), so OTA and version requests would need a relay anyway. **Decision:** serial stays on the legacy path on the web (preview rate, not real-time); the desktop app runs it natively (P6). Viable later option: a worker-owned port — `navigator.serial` is exposed in dedicated workers (Chrome 89+), the main thread only grants permission (`requestPort`), the worker re-finds the port via `getPorts()` / `getInfo()` (ambiguous for identical devices) and owns `readable` + `writable`, control traffic relayed like the sink sockets; needs hardware validation.
- **O2 — Preview cost on desktop.** Measure full DMX at 60 Hz over a `Channel` (512 B × universes). If it is too expensive, send previews at 30 Hz or only the universes the UI shows. **Resolved (P5):** previews are binary `ArrayBuffer`s paced by acks (2 in flight); 62.6 previews/s with the full frame, also hidden — no reduction needed.
- **O3 — Plugin hot reload natively.** `syncModifiers` sends plugin bytes; wasmtime compilation takes milliseconds per module, so cache by content hash. **Resolved (P4/P5):** compile cache keyed by content hash, compiled off the engine thread (`WasmtimeRuntime::compile`).
- **O4 — Live collaboration / agent screenshots** read `outputBuffer` today. Check that previews are enough (they should be, since neither is real-time). **Resolved (P2):** both read previews; previews keep flowing in hidden windows (ack pacing instead of rAF).
- **O5 — Controller input off the main thread** is explicitly out of scope (still open; the reason `backgroundThrottling` stays disabled, P7). Revisit if P0 + D8 do not get button latency under 30 ms. Web MIDI exists only on `Window`, not in workers, so on the web the bytes always arrive on the main thread. The cheapest step would be to forward raw MIDI bytes in the `onmidimessage` handler straight to the engine host, and to evaluate the button runtime (press → preset/flash packets) there. Natively, `midir` could feed the engine thread directly.

---

## 6. Consequences

- Output timing no longer depends on Vue, watchers, layout or window state, on either target. The web keeps the browser's limit for hidden tabs.
- Connector extensions get a second, declarative output API. Existing connectors keep working through the legacy path until they implement `outputSink()`.
- `rs-engine-core` gets a native dependency (wasmtime, feature-gated). The WASM build is unchanged.
- The engine stays one codebase. Parity is enforced by tests, so the two hosts cannot drift apart unnoticed.
