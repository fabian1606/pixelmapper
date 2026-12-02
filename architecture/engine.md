# Engine & Render Loop

## Why Rust + WebAssembly?

All DMX calculation runs in Rust (`rs-engine-core`), compiled to WASM and executed in a Web Worker on the web, and natively in the desktop app ([Native engine host](#native-engine-host-desktop-adr-0005-p5)). The ESP32 is a pure output device and no longer runs the engine (ADR 0001).

1. **Performance**: the engine walks every target, chaser and modifier sample each frame without GC pauses.
2. **Zero-copy DMX access**: `dmx_buffer` lives in WASM memory; `get_dmx_view()` returns a `Uint8Array` view into it.
3. **Code sharing**: browser and the planned Tauri app use the same crate.

Modifier *logic* is not in the engine any more: modifiers are content plugins (ADR §6) — AssemblyScript compiled to their own WASM modules and run through a `ModifierRuntime`. The engine computes phases, samples and blending; plugins only compute one value tuple per sample.

## Threads and data flow

```
main thread                                  engine worker (engine-worker.ts)
───────────                                  ────────────────────────────────
engine-store.ts                              WasmEngine (rs-engine-core)
  build packets on change ──dispatch──────►    dispatch_bin(0x14 / 0x15)
  buildEffectsBin ──syncEffects/dispatch──►    dispatch_bin(0x17)
  buildModifiersBin ──modifiers-sync──────►    WorkerPluginBridge.setTable + dispatch_bin(0x16)
  plugin-store loadWasm ──plugin-load─────►    WorkerPluginBridge.load (PluginInstance per instance)
  overrides / highlight / intensity ──────►    dispatch_bin(0x19 / 0x1A / 0x18 + 0x1D)
  OutputRouter ──sinks────────────────────►    SinkRuntime.setSinks (artnet/websocket, ws-frames)
  connector ──socket.open + MessagePort───►    RelaySocket: the WebSocket to the bridge / strip node
     (sinkSockets, control traffic) ◄─port─►     (control relayed, sink frames sent here)
                                               setInterval(16 ms): set_wall_clock → render
                                                 (final output incl. overrides + highlight)
                                                 → SinkRuntime.frame (encode + send, every frame)
                                                 → request a canvas frame (drawn on the next
                                                   animation frame, see rs-engine-canvas)
  onPreview(dmx, elapsed, sigs)   ◄─preview─   latest frame + clock + signature tuples,
  → faders, live hub, agent           │        only after the previous preview was acked,
    screenshots (outputBuffer),       │        ≤ ~60 Hz (PreviewThrottle)
    legacy connectors (sendFrame /    │
    notifyEngineState, no sink)   ──preview-ack─►
  OutputRouter.handleEvent        ◄─sink.stats / sink.error─
  Watchdog                        ◄─heartbeat── every 250 ms (any message counts)
    silent 1 s (5 min after `busy`) → respawn worker, replay packets/plugins/
    sinks, close relays (connectors reconnect), suspend non-built-in plugins
    (toast); > 3 respawns in 60 s → fatal engine.failed
```

### Engine host (ADR 0005 D4)

The engine is a platform capability. `EngineHost` (`app/utils/engine/engine-host.ts`) is the contract: packets (`dispatch`, `syncModifiers`, `syncEffects`, `reset`), plugins (`loadPlugin`, `unloadPlugin`, `hasPlugin`, `resumePlugins`, `isTrustedPlugin`), clock (`setBpm`, `setSpeed`, `setEpoch`, `alignBeat`), outputs (`setSinks`, optional `supportsSink` / `openSinkSocket`, `requestSignatures`, `onPreview`, `onEvent`) and the editor canvas (`canvas.init` / `post` / `capture`). Events are `plugin-error` / `plugin-log`, `engine.failed` (`EngineFailure`), `engine.respawned` (suspended plugin hashes) and the sink events `sink.error` / `sink.stats`.

- **Web host:** `WorkerEngineHost` (`app/utils/engine/worker-engine-host.ts`) owns the worker. It caches every packet (full packets per type plus an ordered log of the delta packets 0x1B / 0x1C, `PacketReplay`, see [binary-protocol.md](binary-protocol.md#send-policy)), plugin module, the sink set, the signature request and canvas messages so a respawned worker is replayed to the same state, and reports the respawn as `engine.respawned`. It runs `artnet` sinks over a WebSocket bridge and `ws-frames` sinks in the worker (`supportsSink` = `workerSupportsSink`, `sinks/support.ts`) and hands out worker-owned sockets (`openSinkSocket`, see *Output sinks*); a respawn reports every open relay closed (1006), so its connector reconnects to the new worker.
- **Selection:** host code calls `createEngineHost()` from `#platform` (web: `app/platform/web/engine.ts` → `WorkerEngineHost`; desktop: `app/platform/tauri/engine.ts` → `TauriEngineHost`, see [Native engine host](#native-engine-host-desktop-adr-0005-p5)). Only the engine store creates the host. It is a host-only export like `getAppShell()`, not a field of the extension-visible `Platform`: extensions never drive the engine.
- **`EffectEngine`** (`app/utils/engine/engine.ts`) is the facade the app uses, independent of the host: the modifier list and selection, the latest preview (`dmxBuffer`, `lastFrameAt`), tempo layers extrapolated from it (`clockAt`, `beatTimeAt`), `failure` / `generation` / `suspendedPlugins` refs (`generation` bumps on `engine.respawned`, so `FixtureCanvas` re-transfers a fresh `OffscreenCanvas`) and the canvas helpers. Feature code never sees the host or branches on the target.

### Previews and the legacy path (ADR 0005 D3)

Real-time output leaves the worker through its sinks (*Output sinks* below). The main thread only gets **previews**:

| Message | Rate | Consumers |
|---|---|---|
| `preview` `{ dmx, elapsedMs, clock, signatures? }` | at most one per display frame, latest wins | `outputBuffer` / `bufferRevision` (faders, address grid, universe inspector, 3D viewport), `liveHub.ingest` (extension live values), `engine.dmxBuffer` / `lastFrameAt` (agent screenshots, serial store), clock extrapolation, and the **legacy connector path**: `connectionsStore.sendFrame` / `notifyEngineState` for every connector whose sink the host does not run (`OutputRouter.running()` is skipped) |
| `heartbeat` | every 250 ms | watchdog liveness only |

**Pacing (`PreviewThrottle`, `app/utils/engine/preview-throttle.ts`).** A preview goes out only when the main thread acknowledged the previous one (`preview-ack`, posted by `WorkerEngineHost` after the preview's consumers ran) and at least `PREVIEW_MIN_INTERVAL_MS` (10 ms: a cap above the 16 ms engine tick that tolerates timer jitter; the ack keeps the real rate at what the main thread consumes, i.e. at most the display rate) after the last one. A frame skipped while waiting for the ack is posted as soon as the ack arrives (newest wins), so a slow ack costs one round trip, not a tick; it is built only then, from the engine's still-current output (a skipped tick copies nothing — at 1M channels the copy is 1 MB), unless a packet, reset or signature request arrived since that render, in which case the next tick posts. While the main thread is busy no ack arrives, so the worker skips previews instead of queuing them, and posts the then-latest frame once the main thread is free. A preview without an ack for `PREVIEW_STALE_AFTER_MS` (1 s) counts as lost, so a missing ack cannot stop previews for good. The ack was chosen over a main-thread `requestAnimationFrame` because rAF stops in hidden windows, while agent screenshots, live collaboration and extensions read previews there too; message events are not throttled like timers. Signature tuples travel with previews only, so live values update at preview rate.

**Buffer recycling.** A preview's DMX is copied into a recycled buffer (`PreviewBufferPool`, `app/utils/engine/preview-buffer-pool.ts`): with each `preview-ack` the host transfers back the buffer of the preview *before* the one it just delivered (consumers hold only the latest frame; `LiveFrame.dmx` must not be retained), buffers of another length are dropped, a respawned worker starts with an empty pool. The desktop host decodes previews into two JS buffers used in turn (`PreviewDoubleBuffer`, the channel message dies young) and the canvas worker hands drawn frame buffers back (`frame.buffer`). A fresh 1 MB buffer per preview (~60 MB/s at 1M channels) had forced repeated full GCs of the main thread's heap.

**Legacy path (P3).** The full-rate `frame` message is gone (and `EngineHost.onLegacyFrame` with it). Connectors without a running sink — on the web the serial ones (`serial`, `espnow-bridge`, ADR 0005 O1), a `websocket` strip node in direct mode, third-party connectors; in the desktop app everything the native host does not run — get `sendFrame` / `onEngineState` once per preview. That is ~60 Hz while the main thread is idle and nothing while it is blocked: these connectors are documented as not real-time (D2).

**Watchdog.** Every worker message is a heartbeat (`WorkerEngineHost` beats on any message; previews pause while the main thread is busy, so the worker also posts `heartbeat` every 250 ms). A blocked main thread is not a stall: the first check after the block may run before the queued heartbeats, so a check that ran late (more than two intervals) never fires, and one more than the timeout late re-baselines (`app/utils/plugins/watchdog.ts`). Long work without plugin code is announced: the worker posts `busy` before and `idle` after every canvas draw (WebGL calls can wait seconds for a busy GPU process, e.g. SwiftShader while the page scrolls) and around `canvas.init`, scene syncs / patches, `canvas.set_world`, `reset` and packets ≥ 256 KiB (also during the start-up replay); after `busy` the limit is 5 min until the next message. The render tick (plugin code) is never announced, so a runaway plugin is still caught after 1 s. A real stall respawns the worker (the old one is terminated and dropped first); the sink set is replayed and the relays are reported closed, so connectors open new worker sockets. More than 3 respawns within 60 s end in the fatal `engine.failed` (`render`) instead of a respawn loop. Canvas scene payloads are not kept for the replay: `FixtureCanvas` sends the complete payload to every new canvas.

**Hidden tab (browser limit).** The worker's `setInterval(16)` is the output clock. Chromium does not throttle dedicated-worker timers in a visible tab, and a main-thread block no longer touches sink output; a hidden tab may still be throttled by the browser (intensive timer throttling, energy saving), which no architecture can avoid on the web. Use the desktop app (native engine thread, P5) for shows that must run in the background. There is no UI hint for this yet (no existing place for such hints).

### Output sinks (ADR 0005 D2, D5)

`OutputRouter` (`app/utils/engine/output-router.ts`, started by `initEngine`) watches the connector set, each connector's `sinkRevision` and the reactive state its `outputSink()` reads, builds `{ connectorId, spec }[]` (`collectSinks`; a throwing `outputSink()` counts as no sink and is logged once) and calls `engine.setSinks` only when the set changed by value. Specs are plain JSON (`OutputSinkSpec` in `packages/extension-api/src/output-sinks.ts`, see [connectors.md](connectors.md#output-sinks-adr-0005-d2)). `running()` = the connectors whose spec the host supports (`supportsSink`); they get no legacy output.

**Web: sinks in the worker (P3, `app/utils/engine/sinks/`).**
- `SinkRuntime` (`sink-runtime.ts`) groups the supported sinks by kind and socket URL into drivers and calls them for **every rendered frame**, synchronously inside the tick, before the canvas draw. Nothing waits: no socket, not ready, or more than `max(MAX_BUFFERED_BYTES (256 KiB), frame size)` in the socket's `bufferedAmount` (i.e. more than about one older frame still queued; a fixed 256 KiB would refuse a ~1 MB frame set of 1,960 universes whenever the previous one had not fully drained) → the frame is dropped (latest state wins with the next frame) and counted. `sink.stats` (fps, drops, last send) per connector about once per second, `sink.error` from the drivers.
- **Worker-owned sockets** (`relay-socket.ts`, extension API 1.10 `sinkSockets`): a connector calls `sinkSockets.open(url, handlers)`; the host (`sink-socket-relay.ts`) creates a `MessageChannel` and posts `socket.open { url, port }` to the worker, which opens the WebSocket. The connector's control messages go out unchanged, everything the peer sends comes back over the port (protocol: `relay-protocol.ts`), and the drivers of that URL send their frames into the same socket once the connector called `setReady(true)` (after its handshake). The peer sees one client, and the order of control and frame messages is the order of one socket. One socket per URL; a second `open` replaces the first.
- **`ArtNetDriver`** (`artnet-driver.ts`): all `artnet` sinks of one bridge URL → ONE frame set per frame (`frame-set.ts`, parity-tested against the connector's encoder). The entries (route id + DMX offset per route) are planned once per route change or frame length; each frame only copies the 512-byte universes into a buffer that is reused while the socket's `bufferedAmount` is 0 (`writeUniverseFrameSet`). Route ids are the smallest free ids, allocated with a moving cursor (linear rebuild). The driver owns the connection's `dmxRoutes` table (stable route ids, re-sent before the next frame set when it changed or the socket became ready), sends it with command ids from `0x80000000` (the backend counts from 1) and consumes the results of those ids (a rejection = non-fatal `sink.error` of every connector on that bridge). Targets the bridge would refuse (Port-Address range, missing node id, not IPv4, broadcast — interfaces read from `hello` / `bridgeStatus`) never enter the table. The bridge limits the rate per node (RefreshRate, keepalive).
- **`WsFramesDriver`** (`ws-frames-driver.ts`): `TYPE_STRIP_SLOTS` when the layouts change or the socket becomes ready, then one `TYPE_PIXEL_FRAME` per slot (`esp-encoding.ts`, parity-tested against `connector-esp/protocol.ts`). Slots the firmware format cannot carry (index ≥ 255, > 65,532 bytes) are skipped and reported once (non-fatal `sink.error`).
- Not run in the worker: `serial-esp` (O1, below) and `artnet` over the in-process bridge (desktop; the native host runs it).

**O1 — serial in the worker: not done.** A transferred `port.writable` does not help: the WHATWG transfer steps pipe the cross-realm stream into the original stream in the original realm, so the underlying serial write still runs on the main thread's event loop, and Chromium's serial writable has no transfer optimizer. Measured in headless Chromium 151 with a main-thread `WritableStream` transferred to a worker that writes every 16 ms: worker writes max 20 ms apart, sink writes stalled for the whole 500 ms block and then burst (max 517 ms gap). The main thread also loses direct writes (the original stream is locked). A worker-owned port (`navigator.serial.getPorts()` in the worker, exposed in dedicated workers since Chrome 89, with control traffic relayed like the sockets) is viable but needs port re-identification and hardware validation; it is left for later. Web serial connectors stay on the legacy path.

**Measured (P3 exit criterion, headless Chromium, `dev:nuxt`, real `pmnet-bridge serve` + `pmnet sim` behind a UDP relay counting ArtDmx per Port-Address):** before P3 (P2 legacy path) 41 ArtDmx/s idle, 3.6–4.0/s while the main thread runs 500 ms busy loops (gaps of ~500 ms); with the worker sink 41/s idle and 40.8–41.2/s blocked, max gap 37 ms, no gap over 100 ms. 41 instead of 44 is the bridge's 44 Hz cap on a 16 ms tick (frames at 16/32 ms spacing). Opt-in e2e of the same path in Node: `extensions/connector-artnet/e2e/worker-sinks.e2e.test.ts`.

Sink events map back onto the connector (`applySinkEvent`): a fatal `sink.error` appends `[sink] stopped: …` to `logs` and sets `status = 'error'` + `errorMessage`; a non-fatal one only logs (the same message at most once per 5 s); `sink.stats` is kept per connector (fps, drops, total drops, last send), and the first send after a fatal sink error clears it again (`status = 'connected'`). A status the connector set itself (e.g. Art-Net node offline) is never touched.

**Hand-over (P7).** After each `setSinks` the router calls `onSinkRunning(true | false)` (API 1.11) on connectors entering or leaving `running()`, so they release legacy output state that keeps sending on its own (the Art-Net connector's routes on its bridge session, which the bridge would refresh every second — a second source next to the sink). The sink side cleans up too: the worker's `ArtNetDriver` sends an empty `dmxRoutes` when the last sink of a bridge goes (the relay socket stays open for control), the native host sends the reduced table per removed connector and closes its session with the last spec. Details: [connectors.md](connectors.md#output-sinks-adr-0005-d2).

### Build location and handshake

The WASM packages are built by `bun run build:wasm` (`scripts/build-wasm.ts`) into `rs-engine/core/pkg` and `rs-engine/canvas/pkg` and imported as `rs-engine-core` / `rs-engine-canvas` through an alias (`scripts/engine-packages.ts`, used by `nuxt.config.ts` and `vitest.config.ts`). They are **not** in `node_modules` and not in `package.json`: `bun install` deleted the builds there (black output after every install), and bare resolution in a worktree nested in the main checkout (`.claude/worktrees/*`) fell back to the parent's stale build. `dev`, `dev:nuxt` (and so `dev:tauri`), `build` and `generate` run `ensure:wasm` (`--if-stale`: rebuild when the output is missing or older than the crate sources). The Vite plugin `scripts/vite-project-guard.ts` refuses any module loaded from a `node_modules` outside the checkout.

On start the worker checks the loaded modules (`app/utils/engine/engine-abi.ts`): `engine_abi_version()` must equal the host's `ENGINE_ABI_VERSION` (Rust: `rs-engine/core/src/lib.rs`; bump both on incompatible changes to the bindings or packet formats) and all `WasmEngine`/`WasmCanvas` methods the host calls must exist. Failures are posted as `engine-error` (`EngineFailure`: `load`, `abi` fatal; `render`, `dispatch` (packet returned -1) non-fatal, each reported once); a worker that fails to load at all surfaces through `worker.onerror`. `EffectEngine.failure` holds the fatal cause (the host reports failures as `engine.failed` events), the store shows a toast (`initEngine`), and live observations return `engine-unavailable` instead of measuring the all-zero buffer.

## rs-engine-core

| Module | Role |
|--------|------|
| `engine.rs` | `EffectEngine`: targets, heads, instances, `render`, blending, signature readback; declares the render internals below |
| `chasers.rs` | Compact chaser store: distinct timings (deduplicated by bits) evaluated once per frame, step values in a flat arena, per-target slots |
| `layout.rs` | `LayoutIndex`: per-target tables (DMX slot, range, fine slot), clusters (coarse channels of one head at one position), slot-disjointness flags; `build_heads` |
| `modifiers.rs` | `SampleCache` per modifier instance: samples with their static fields, per-frame BASE / PHASE (`frame`: a `SampleFill` the runtime writes straight into plugin memory; `fill`: in place for runtimes without `render_fill`), blend (one loop per output × mode) |
| `par.rs` | Chunked loops on the rayon pool (native only; wasm32 runs one chunk), `Scatter` for disjoint scattered writes, `join`, `drop_later` |
| `effect_cache.rs` | Per-cluster caches of the effects stage: segment spatial / reach / spot falloff, texture seeds / points, noise step pairs and Perlin slices |
| `bin_protocol.rs` | Payload parsers for 0x14 / 0x15 / 0x16 / 0x17 / 0x18 (see [binary-protocol.md](binary-protocol.md)) |
| `timing.rs` | Layer timing of the effect editor: clock, common cycle, playback, per-step positions (§ Effect timing); mirrored in `app/utils/effects/timing.ts`, parity-tested on `timing_vectors.json` |
| `effects.rs` | Effects stage: targets of an effect, mask + textures on intensity channels |
| `view.rs` | View faces: `ViewFace` (wire ids, unknown = top), `project(x, y, z) → (u, v)`, `ViewCache` (projected targets / heads + `Room` per face in use); mirrored in `app/utils/views/view-faces.ts`, parity-tested on `view_vectors.json` (see *View faces*) |
| `motion.rs` | Motion segments: spatial position, easing, envelope, mask |
| `texture.rs` | Textures: strength LUT, native Noise (port of `plugins/noise`), Sparkle, Strobe, anchor weights (front / space area) |
| `signatures.rs` | `Signature` (scalar / rgb / panTilt), color-system read/write (RGB, RGBW, RGBA, CMY), 16-bit pairs, range remap |
| `phase.rs` | Speed phase (time / beat; a length of 0 is frozen) and phase speed |
| `distribution.rs` | Per-sample `spatial`, `rank`, `distGroup` of an instance's distribution (ADR A20); mirrored in `app/utils/engine/distribution/sample.ts`, parity-tested on `distribution_table.json` |
| `beat_clock.rs` | Piecewise BPM integral (`set_bpm_at`) so beat time is continuous across tempo changes; `align_to` (tap alignment) slides the grid onto a tap by running ±(error/4) faster for `NUDGE_BEATS` = 4 beats — no phase jump, presets keep running |
| `speed_layer.rs` | Global speed multiplier on top of the base beat: effective beat `E` and speed time `T`; changes switch on the next common beat (see *Tempo layers*) |
| `runtime.rs` | `ModifierRuntime` trait (`render`, `render_fill` with a `SampleFill` source + the engine's `parallel` flag), `FrameCtx` / `Sample` (20 f32 each), `NullRuntime` |
| `runtime_js.rs` + `js/plugin-bridge.js` | Browser runtime: calls `globalThis.__pmPluginBridge` (the worker's `WorkerPluginBridge`) |
| `output_layers.rs` | Output layers after the remap (ADR 0005 D1): fader overrides (0x19) and the highlight blink (0x1A) on the host wall clock; golden vectors `output_layers_vectors.json` shared with vitest |
| `runtime_wasmtime/` | Native runtime (feature `native-runtime`, non-wasm32 only): `WasmtimeRuntime`, the wasmtime twin of `WorkerPluginBridge` (see *Native plugin runtime*) |
| `wasm_bindings.rs` | `WasmEngine` for the worker |

### Render pipeline (`EffectEngine::render`)

Benchmark and baseline numbers at 10k–1M channels: [performance-baseline.md](performance-baseline.md).

**Data layout and threading (million-channels work).** The steps below describe *what* is computed; *how* is laid out for 1M channels, with output bit-identical to the plain per-channel loops (golden frames, `tests/threads.rs`, `examples/render_bench_digest.rs`):

- *Syncs.* `sync_layout` builds `targets`, `heads` (`layout::build_heads`, no per-head allocation; a stable sort only when the layout is not already in (fixture, head) order), the room and the `LayoutIndex` (SoA per target: DMX slot, range, fine slot; clusters; `unique_dmx` / `coarse_disjoint` flags) partly side by side (`par::join`), bumps the layout revision (drops effect plans and sample caches) and frees the packet's entries on a pool thread (`par::drop_later`). Chaser configs survive a layout sync per DMX slot as before. `sync_channels` stores configs in `chasers.rs`: one timing per distinct (playing, step count, active step, value count, durations, resolved step lengths, playback, cycle) by exact bits, one value range per `ChannelEntry`; replaced configs are compacted once the arena is more than twice its live size. A layout delta (0x1C, `apply_layout_delta`) moves whole fixtures in place through the target range per fixture that `sync_layout` records (`layout::FixtureRange`): it rewrites target and head positions, re-derives the clusters only when the split inside a moved fixture changed, recomputes the room and patches only what the moved fixtures touch (`layout::Moved`: target, head and cluster ranges): their projections in every cached face (`ViewCache::update_moved`, face rooms recomputed), the segment / texture cache entries of their clusters in every plan (`EffectsCache::update_moved`; noise patch points recomputed and their Perlin slices dropped; seeds, jitter and step pairs depend only on fixture and head) and the position fields of their modifier samples (`SampleCache::update_moved`, through the same `Placement` code as the build; `u`/`v` of every sample only when the face's room changed). Chaser slots, DMX tables and the layout revision stay. A changed cluster split, or a move of more than a quarter of the targets (and more than 4,096), drops the position caches and bumps the revision instead (one parallel rebuild on the next frame). 1M channels, realistic stack: the delta 1.1–1.3 ms, the frame after it ≈ a steady frame (13–15 ms, before: 40 ms).
- *Layout jobs* (`layout_job.rs`). A full layout sync is three steps: `layout_job` (render thread: the old chaser slot per DMX slot, the layout / slot revisions, optionally copies of the effect and modifier lists), `LayoutJob::build` (any thread, no engine access: parse, targets, heads, room, `LayoutIndex`, slot map, and with the lists the first frame's view projections, effect plans with every segment / texture cache and the modifier sample caches) and `install_layout` (render thread: swaps the tables in, frees the old ones on a pool thread). A job whose base changed before the install (a channel or layout sync in between) recomputes its slot map from the current targets and drops its caches, so the install always equals `sync_layout` on the engine's current state; prebuilt caches are validated on use like any other. `sync_layout` runs the three steps back to back without caches. The native host builds large layouts this way (*Layout jobs* under Native engine host); the web worker dispatches synchronously.
- *Step 1* evaluates every distinct timing once (step position, fade factor), then every target reads its own step values: `step(prev) + (step(index) − step(prev)) × factor`, as in `chaser_value`.
- *Step 2* computes the factor (mask × texture stack) once per **cluster** and scales the cluster's targets right after it in the same pass when that equals two separate passes (one chunk, or `coarse_disjoint`; else factors first, then the targets in target order) (consecutive coarse channels of one head at bit-identical positions, e.g. an RGB pixel) and applies it to every channel of the cluster the effect scales. Per effect a plan (scaled targets, their clusters) is cached until its channel types / fixture mask or the layout change; per segment the spatial position, pattern reach and spot falloff, per texture the head seeds and face points, for noise the jitter, the shaped step pair (refreshed when the step changes) and the two Perlin slices (shifted by one slice when the patch time advances by one). Sparkle scans from the newest slot backwards and stops at the newest started flash (the same maximum as the full scan). Effects whose segments use random grouping run the original per-sample path serially (its permutation cache is shared over the frame).
- *Known limits (exactness first).* (1) **Random grouping** keeps the serial, uncached path for every effect of the frame: `Distribution::sample` caches permutations by rank count only (`frame_perms`), shared by all segments of all effects in the frame, so the first segment evaluated with a given count fixes the permutation (its seed) for the rest of the frame. A per-segment cache (what the parallel path would need) uses each segment's own seed and gives different output whenever two random-grouping segments with different seeds share a rank count; reproducing the first-come order exactly would mean replaying the serial evaluation order. Not done; such shows cost the pre-cache price (≈ the baseline's `effect-segment` row per random-grouping effect). (2) **Shared DMX slots**: a stage runs in parallel only when the slots it writes are pairwise distinct (`unique_dmx`, `coarse_disjoint`, per-instance `disjoint`); a rig where two channels write the same slot runs that stage serially in target / sample order, because the last writer wins and the order is the output.
- *Step 3* keeps a `SampleCache` per instance key: refs and every sample field except BASE0..2 and PHASE, rebuilt when the layout revision, key, signature, fixture mask, channel types, distribution or view face differ (checked every frame). Per frame only BASE (from `render_buffer`) and `PHASE = timePhase − spatial` change. A runtime with `render_fill` (wasmtime) asks for the samples per chunk (`SampleCache::frame`) and gets each chunk as one block copy of the cached samples into plugin memory followed by the per-frame BASE / PHASE fields (no fill + copy); other runtimes (browser bridge, test runtimes) get `fill` in place and one `render` call. rgb caches also keep compact color slots per sample (`RgbSlots`: 4 × u32 DMX + color system, 20 B) that the BASE read and the blend use instead of the ~140-byte `Head`. A runtime whose successful `render_fill` writes every output (`fill_writes_every_output`, wasmtime) gets the output buffer without zeroing. The static part is not kept resident in plugin memory between frames and is not written as a delta: a plugin can write anywhere in its memory (wasmtime offers no write protection for a range of a linear memory, and a second memory is not visible to the SDK), and at 1M samples the 80 MB of samples do not fit the 16 MiB memory cap anyway; both runtimes hand it complete samples on every call.
- *Threads.* On native builds the per-target, per-cluster and per-sample loops run in chunks on the rayon global pool (sized by the host, `par::configure`; one-off builds such as layout jobs run on a separate background pool, `par::background`) (`par.rs`; `EffectEngine::set_parallel(false)` or the wasm32 build run them in one chunk). Values never depend on the chunking. Loops that write scattered slots run in parallel only when the slots of different items are pairwise distinct (`unique_dmx` for chasers / output, `coarse_disjoint` for effects, a per-instance check for modifiers, a per-call check for intensity), else serially in the original order. Plugin calls of one instance are split over the pool only by the native runtime (*Parallel frames* under Native plugin runtime), with output equal to the serial call.

1. **Base values** — every target's chaser value (0–255) into `base_buffer` and `render_buffer` (step at the layer clock, see Effect timing; a step fades in from the previous step in play order over `fadeDuration`).
2. **Effects** (packet 0x17, `effects.rs`) — for each effect, every coarse channel of its category types on its fixtures that is an *intensity* channel (color types RED…INDIGO and DIMMER, ids 0–13; others pass through, plan D7) is multiplied by:
   - positions are the targets' projection onto the **view face of each element** (every segment and texture reads its own face, see *View faces*; `top` = world x/y);
   - the **motion mask** at the motion progress: 1 without segments; else the active segments composited bottom → top by timeline row (the parser sorts by `row`, highest first) with each content segment's blend mode starting from 0 (`blend.rs`, ABI 9: add, max = union, min, override), then multiplied by every Intersect (multiply) segment's value and by `1 − v` of every Subtract segment, whatever their row (an Intersect without content shows itself); all `add` = the sum clamped to 0–1, 0 outside every segment. Segment value = `strength × envelope(frac(phase))` with `q` = eased local progress in the segment window and `s` = the sample's spatial position (`distribution.rs`: travel = linear origin→target, expand = radial with the radius as handle length, rotate = conical, pattern = folded rank / rank count). Travel/expand: `phase = q × (repeat + 1) − s`, 0 outside `0..repeat` (every sample with s in 0–1 gets `repeat` full passes inside the segment); rotate and pattern: `phase = q × repeat − s`, cyclic (pattern = one round through the ranks per repeat; ranks resolved and folded in TS, `app/utils/effects/pattern.ts`, per fixture or per head — `Segment::pattern_rank(fixture, head)` takes the head rank, else the fixture rank; samples without a rank stay dark). `front: spot` (width > 0, travel/rotate) multiplies the segment value by `1 − smoothstep(w/4, w/2, d)`: travel `d` = distance from the arrow line, rotate `d` = distance from the orbit ring (radius, else |target − origin|, else 0.25) — an orbiting spot. The envelope normalizes attack/hold/release/gap to one pass (linear ramps; all 0 = hold);
   - every active **texture** (window on the texture progress) has the gain `1 − k × (1 − n)`; the gains are composited bottom → top by timeline row with each texture's blend mode starting from 1 (`blend.rs`; default `multiply` = `v ← v × (1 − k × (1 − n))`), `k` = strength LUT at the texture's local progress, `n` = texture value. Noise is keyed per fixture head (fixture hash, head, texture seed) and steps `rate` times per beat (default 8); coherence uses Perlin patches at the sample position. Sparkle (per head, seeded): 8 slots per beat, a slot flashes with probability `density` at a random point inside it, the flash decays as `(1 − age/decay)²` over 0.05–2 beats; `n` = flash level (0 between flashes). Strobe: `n = frac(phase + scatter × hash(head)) < flash ? 1 : 0`, phase = beat time / rate (beats) or `time_ms / 1000 × rate` (Hz) when the texture layer is in time mode. Anchors weight `k`: `progress` × 1, `front` × the (blended) motion mask of the sample, `space` × the area weight (1 inside the rectangle, smoothstep to 0 over a soft edge of 15 % of its smaller side, min 0.01).
   The result also becomes the modifiers' base (`base_buffer`).
3. **Modifiers, in list order** — for each enabled instance:
   1. *Collect samples* by signature: `scalar` → one sample per targeted channel (filtered by channel types and fixture mask); `rgb` → one per head with a color system; `panTilt` → one per head with pan + tilt.
   2. *Fill `FrameCtx`*: time, beat time, BPM, phase speed, arity, instance seed, strength, and (v1.1) `timePhase`, `rankCount`, `distGroupCount`, (v1.2) `spread` and the handle.
   3. *Fill samples*:
      - x/y on the instance's view face (`top` = world x/y), the true height `z`, and `u`/`v` in that face's room;
      - the distribution values (`spatial`, `rank`, `distGroup`, see below) and the legacy `phase = timePhase − spatial`;
      - rank among targeted fixtures, head index/count;
      - a stable 24-bit seed of (fixture id hash, head, instance);
      - the current working values (`base0..2`, normalized) and the channel-type seed.
   4. *Run the plugin* via `ModifierRuntime::render_fill` (native) or `render` (one call per instance per frame, all samples at once). A runtime error disables the instance until its plugin or params change (`retry_disabled` after plugin loads).
   5. *Blend* into `render_buffer` (ADR amendment A13):
      - `bipolar`: `v = base + strength × (out − 1) / 2` (out = 1 lands on the base, −1 on base − strength); `add` applies `prev + (v − base)`, other modes combine `prev` and `v`.
      - `scale` (A20): `factor = 1 − strength + strength × out`, `mapped = base × factor`; `add` applies `prev + (mapped − base)`, `multiply` `prev × factor`, others combine `prev` and `mapped`.
      - `absolute`: `mixed = blendOp(prev, out)`, then `prev + (mixed − prev) × strength`.
      - rgb heads write through their color system (RGBW white = min(r, g, b), CMY inverted); pan/tilt write 16-bit pairs when a fine channel exists.
4. **Intensity** — `render_buffer` values multiplied by the master / group dimmer factors (unlisted channels stay at full). Since ABI 12 the host sends a map (0x18: slot → dimmer class) and one factor per class per fader tick (0x1D); `intensity.rs` expands them into the `(slot, factor)` list `set_intensity` holds (factors ≥ 1 skipped, clamped to 0..1), so this stage is unchanged. Programmed values and modifier state are untouched; signature readback sees the dimmed values.
5. **DMX** — `render_buffer` remapped to each channel's `[rangeMin, rangeMax]` into `dmx_buffer`.
6. **Output layers** (ADR 0005 D1, ABI 10; `output_layers.rs`) — written onto `dmx_buffer` after the remap, so `get_dmx_view()` is the final output and the host never modifies frames:
   - *fader overrides* (packet 0x19): each `(dmx index, value)` replaces the byte (also on unpatched channels; indexes beyond the buffer are ignored);
   - *highlight* (packet 0x1A): on top of everything, each slot gets its `on` value while `floor(wall_ms / halfPeriod) % 2 == 0`, else its `off` value (2 Hz at the default 250 ms). `wall_ms` is the host's wall clock (`Date.now()`, f64) set with `set_wall_clock` before each render — the same phase as the former `highlightPhaseOn(Date.now())` on the main thread. The engine clock (`time_ms`, f32 since the project's clock epoch) is not used on purpose: an epoch restored from an old snapshot is days in the past and f32 then loses the millisecond precision the 250 ms halves need.
   The worker draws the canvas from the same view, so the 2D editor now shows overrides and the highlight blink as well (before P1 it showed the engine output without them). Signature readback (`read_signatures`) reads `render_buffer` and is unaffected, as before.

### Signature readback (live values)

`read_signatures(requests)` returns the normalized tuple of each requested `(group index, signature)` after the last render — 3 f32 per request, NaN when the fixture lacks the channels. `scalar` reads the DIMMER channel (else the first channel), `rgb`/`panTilt` the first matching head. The worker attaches the tuples to previews only while extensions subscribe to `signature` live targets (see [extensions.md](extensions.md)).

`read_head_signatures(requests)` is the per-head variant used by observation previews ([observability.md](observability.md)): flat `(group index, head index, signature id, channel type id or 255)` quads, 3 f32 each (NaN = unavailable); scalar reads the head's channel of the given type (255 = DIMMER, else the head's first channel).

### WASM bindings (`WasmEngine`)

```rust
pub fn dispatch(&mut self, packet_type: u8, data: &[u8]) -> i32   // count or -1
pub fn render(&mut self, time_ms: f32, delta_time_ms: f32)
pub fn set_wall_clock(&mut self, wall_ms: f64)                     // ABI 10: Date.now() for the highlight blink (before render)
pub fn set_bpm_at(&mut self, bpm: f32, at_ms: f32)                 // base tempo change on the beat clock
pub fn align_beat(&mut self, tap_ms: f32, now_ms: f32)             // tap alignment: nudge the base beat grid onto a tap
pub fn request_speed(&mut self, speed: f32, now_ms: f32)           // speed multiplier, switches on the next common beat
pub fn beat_time(&self, time_ms: f32) -> f32                        // effective beat E (sent with every frame)
pub fn base_beat_time(&self, time_ms: f32) -> f32                   // base beat B (the music)
pub fn speed_time(&self, time_ms: f32) -> f32                       // speed time T (ms × multiplier)
pub fn speed(&self) -> f32                                          // active multiplier
pub fn reset_clock(&mut self, bpm: f32)                            // new clock epoch
pub fn retry_disabled(&mut self)                                   // after plugin loads
pub fn read_signatures(&self, requests: &[u32]) -> Vec<f32>
pub fn read_head_signatures(&self, requests: &[u32]) -> Vec<f32>
pub fn get_dmx_view(&self) -> js_sys::Uint8Array                   // zero-copy, final output (output layers applied)
pub fn engine_abi_version() -> u32                                  // free function: host handshake
```

## rs-engine-canvas (editor canvas)

The 2D editor canvas is `rs-engine/canvas` (WASM, WebGL2). It is drawn by the engine worker on the web (transferred `OffscreenCanvas`), by `engine-canvas-worker.ts` in the desktop app and by a main-thread `WasmCanvas` for `renderer: 'local'` views; `FixtureCanvas.vue` also keeps a main-thread `WasmCanvas` without GL for synchronous hit tests. Built for ~333k heads: frame cost scales with what is visible and needs a handful of GL draw calls.

- **Two renderers, one context.** An instanced WebGL2 pass (`gpu.rs`, `shaders.rs`) on femtovg's context draws every head, kind emitter, border ring and polyline strip body (one quad per instance; geometry in world px, camera in the vertex shader). femtovg (`femto_parts.rs`, `render.rs`) keeps the grid, ground line, labels, marquee, kind bodies that are not plain polylines, kind outlines/handles, custom SVG fixtures and pick marks. Its fragment shader reproduces femtovg's output: curves flattened like `tesselate_bezier` (tess_tol 0.25) with the distance taken to the chord, 1 px fill/stroke fringes, sub-pixel strokes as alpha w², polygonal round caps; dots with ≤ 8 flattened points are rasterized from femtovg's actual fan + fringe triangles (they look brighter than their area); mirrored frames follow femtovg's concave path (0.5 px fatter).
- **Order.** Fixtures paint far → near. `frame.rs` assigns each fixture's parts to alternating slots (femtovg even, instanced odd); a part goes into the first slot of its type after every overlapping (draw bounds + screen margin) part drawn before it, so without femtovg overlaps a frame is one instanced draw between at most two femtovg flushes.
- **Per layout, not per frame.** `scene.rs` builds per fixture (draw order): draw bounds and their R-tree (culling: visible fixtures are one tree query, or all when the scene fits), label anchors, DMX span, instance ranges and the instance buffers (`instances.rs`). Selection, remote selection and effect roles rewrite only ring/outline paint. Fixtures that collapse at the current zoom (side views) are rewritten per zoom level. The scene is built lazily on the next frame, so the hit-test mirror never builds it.
- **Per frame.** `prepare_frame` plans the frame and returns the DMX range `[lo, hi)` the visible fixtures read; the host copies only that range into `dmx_input()` and calls `render_prepared` (`app/utils/engine/canvas-frame.ts` → `drawCanvasFrame`; `draw(dmx, ms)` remains for small embedded views). Light colours are written only for visible fixtures (plain RGB pixels straight from the DMX bytes, everything else through `photometry.rs`) and only changed instance ranges are uploaded.
- **Off the output path.** The engine worker's tick only requests a canvas frame; `CanvasFrameScheduler` draws on the next animation frame in its own task (latest output, at most one draw per display frame), so output never waits for more than one canvas frame. The desktop canvas worker paces previews the same way.
- **Scene payload.** `FixtureCanvas.vue` sends `canvas.sync_scene` with the payload of `canvas-scene-encoder.ts`: per fixture a keyed record (fixture-level JSON + packed photometry, beams, emitters) cached until one of its inputs changes; versions are unique per page, every payload is complete. `WasmCanvas.sync_scene` decodes only records with a new (key, version) and, when only placement changed (same keys and order, same depth and instance count), updates those fixtures in place (spatial index, occlusion, their instances) instead of rebuilding. `sync_fixtures(json)` stays for the version preview.
- **Editor side of the patches.** `CanvasSceneEncoder.update` compares each fixture's record inputs without allocating and returns only the changed records while the record layout (fixtures and order) is the one of the last complete payload; `payload()` builds the complete payload lazily (layout change, new canvas after `invalidate`, worker respawn). Drag / rotate frames pass the moved fixtures as a hint, so a frame compares only those. Patches go to the worker as `canvas.patch_scene` through `EngineCanvasHost.send` (not kept for respawn replay).
- **Selection, moves, references** (1M channels). The selection is not part of the records: `CanvasSceneEncoder.selectionDelta(covered)` returns the record keys added / removed since the consumers' last state (O(old + new selection); `reset` after `invalidate`), sent as `canvas.set_selected_keys` (typed arrays) → `WasmCanvas.set_selected_keys(added, removed, reset)`, which keeps a key set (applied to every record it decodes) and rewrites only the changed fixtures' ring paint. A position-only change of a non-kind fixture at the same depth (drag frames, undo of a move) goes as a move (`takeMoves` → `canvas.move_scene` 'PMM1': key, version, worldX, worldY as f32 — the value the JSON record would parse to) instead of a re-encoded record. Record bytes are not kept per fixture: a record is encoded for the payload that sends it; a complete payload for a new consumer re-encodes every record under its version. After a layout change (group / ungroup / delete / reorder) a consumer that holds the previous layout gets a payload whose unchanged records are references (length 0xFFFFFFFF, no bytes; `sync_scene` errors and keeps the scene on a reference it does not hold); such payloads are sent unkept (`syncCanvasScene(payload, true)`).
- **Hit-test mirror.** The main-thread `WasmCanvas` of the worker mode is `set_hit_test_only(true)`: no occlusion flags (drawing only), and spatial index updates are deferred: queries (`hit_test*`, `marquee_select`) answer from the tree minus the changed fixtures plus their current nodes (same hit set and order), and fold the changes into the tree (replace, or one bulk rebuild when stale or more than 1/8 changed) only beyond 1/8 of the fixtures. Rotation-corner hit tests ask the tree for the fixtures whose envelope lies within the corner reach of the pointer (O(log n + nearby), was a scan of all multi-beam fixtures: ~100 ms per pointer move at 1,959 strips × 170 heads in WebKit); handle hit tests visit only fixtures whose handles can be active (`handle_idx`: selected or in edit mode, kept in step on selection changes). A 40k-fixture drag frame thus costs the main thread a move payload, no wasm tree work.
- **Scene patches.** `WasmCanvas.patch_scene(payload)` takes the same layout with only the changed records; every key must already be in the scene (same fixture set and order), unknown / repeated keys or a malformed payload return an error and change nothing. The result equals a complete `sync_scene`. A persistent key → draw-index map (`key_index`, rebuilt in `load_fixtures`) finds the fixtures.
- **Incremental in-place update** (both paths): R-tree nodes of the changed fixtures are removed and reinserted, occlusion is recomputed only for the changed fixtures and the fixtures whose center lies in an old or new envelope of a changed one, and the scene's bounds tree / overall bounds / max stretch are updated incrementally, so one moved fixture costs O(log n) (200k fixtures: ~0.01 ms vs. ~200 ms rebuild, release native). `hits_at` pre-sorts hits by draw index and `marquee_select` returns draw order, so answers never depend on the R-tree's layout. Depth / id / SVG changes fall back to the full rebuild.
- **Verification.** `patch_tests.rs`: random patches, moves, selection deltas and reference reorders leave a canvas (and a hit-test mirror, for its queries) equal to a fresh complete sync. `tests/canvas-visual/` (opt-in, Playwright): `run.ts capture` renders 38 scenes (SwiftShader, deterministic; `--worker` draws through an `OffscreenCanvas` in a worker via the split DMX path), `compare` diffs them against the femtovg-only baseline in `baseline/`, `bench` measures frame times for 1k–333k heads (Metal GPU).

## View faces (ABI 8: per element)

Modifier instances and effect elements (motion segments, textures, step gradients; per element since ABI 8, before ABI 8 per effect) compute in 2D on the projection of the heads onto their *view face* (view faces plan, Phase 5; [view-faces-implementation-plan.md](view-faces-implementation-plan.md)). Depth is ignored; plugins are unchanged: `Sample.x/y` are the projected (u, v), `Sample.z` stays the true height, `Sample.u/v`, `Frame.worldAspect/worldDepth` come from the room of the face.

| face | u | v |
|------|---|---|
| top | x | y |
| bottom | x | 1 − y |
| front | x | −z |
| back | 1 − x | −z |
| right | 1 − y | −z |
| left | y | −z |

- **Data model:** `MotionSegment.view` / `Texture.view` / `StepGradient.view` / `ModifierInstance.view` (missing = top); `Effect` has no face. A new element takes the current canvas face (`useCanvasViewStore().face`) when it is created and keeps it forever; split copies, presets and snapshots copy it (plain JSON). One effect can mix faces: motion segments in different rows run at the same time and add up, e.g. a `pattern` segment in top (selecting towers) plus a `travel` segment in front (floor → top sweep). `top` is never stored, so top-view projects serialize unchanged. Agent ops: `modifiers.add { view }` (validated with `isViewFace`, default top; the spread axis and ranks are computed on that face); `modifiers.list` reports `view`.
- **Packets:** one `u8` view id per motion segment and per texture (0x17 v5) and per instance (0x16 v3), see [binary-protocol.md](binary-protocol.md#view-faces-0x16-v3-0x17-v5). The layout packet already carries the true 3D head positions.
- **Engine cache:** `EffectEngine::views` (`ViewCache`) holds, per face that any segment / texture of an effect (`EffectDef::faces()`, a `u8` face set) or an enabled instance uses, the projected (u, v) of every target and head and a `Room::from_points` of the projected targets. It is cleared on layout sync and rebuilt lazily at the start of the next frame (`ensure_views`), so frames do no projection work or allocation. `top` is never cached: it reads `world_x/y` and the layout room directly, bit-identical to the engine before view faces. Per frame, `render_effects` fills a stack `FacePoints` (one (u, v) per face in the effect's face set) for each target; `motion::mask` reads `points.get(seg.view)` per segment, and each texture its own face for the space-anchor area and noise position (the `front` anchor uses the summed mask, which is face-independent).
- **Host mirrors:** pattern ranks per segment on the segment's face (`patternFixtures(fixtures, face)`, cached per face per packet in `buildEffectsBin`: top = heads' x/y with the fixture rotation frame; other faces = projected `beamWorld3` heads in a canvas-aligned frame), modifier order ranks (`resolveDistribution` projects the fixture origins with `m.view`), step gradients on the gradient's own face (`gradientChannels(…, viewFaceOrDefault(g.view))` in `applyEffectGradients`), the observation preview (`withSpread` projects the head samples) and `sampleDistribution` (inputs are face coordinates).
- **Tests:** `view.rs` / `view-vectors.test.ts` (shared vectors), `view_engine_tests.rs` (six upright bars: a front-face gradient top → bottom runs along every bar in sync, equals the same rig laid flat in top; top keeps one value per bar), a mixed effect (pattern in top + travel in front, same window) whose mask is the clamped sum of both parts, an all-top effect independent of height with no face cached; encoder tests for the per-element view bytes, per-segment pattern ranks and versions, a WASM round trip with a front-face spot.

## Tempo layers

Three layers produce the clock of every frame (ABI 4):

```
t (ms since epoch, wall)
 └─ Layer 1  BaseClock (beat_clock.rs)   B(t): base BPM segments + tap nudges = the music
     └─ Layer 2  SpeedLayer (speed_layer.rs), multiplier m switched at base beats b0
           E(B) = e0 + m·(B − b0) + nudge   effective beat  → beat-mode phase, plugin BEAT_TIME, BPM = base·m
           T(t) = t0 + m·(t − ts)           speed time (ms) → time-mode phase, chasers, effects
```

- **Base tempo** (`set_bpm_at`) and **tap alignment** (`align_beat`) only touch layer 1. The tap nudge runs the base clock ±(error/4) for 4 beats until the tap sits on a whole beat. The clock epoch is never re-anchored, so presets never restart.
- **Speed** (`request_speed`) is quantized: it switches at the next *common* beat, a whole base beat where `E` is whole as well. ×1→×2 switches on the next base beat; ×1→×½ switches within 2 beats. `E` and `T` stay continuous, and the new grid is phase-locked to the music. Without a common beat (unfreeze, continuous fader values such as ×1.37), the switch happens at the next base beat. A 4-beat nudge then slides `E` onto a whole beat when the new speed can lock (×n, ×1/n). A newer request replaces a pending one.
- Plugins still get wall time as `TIME_MS`, because trigger edges are stamped with it. Only the speed phase uses `T`. For time-mode instances, `PHASE_SPEED` is scaled by `m`.
- The engine host sends `{ beatTime, baseBeat, speedTimeMs, speed }` with every preview. `EffectEngine.clockAt()` on the main thread extrapolates from it.
  - Beat indicators (`useBeatPulse`), BPM displays, the live hub `beat` and the project scope use **B** / base BPM.
  - Previews (`sampleClock`) use `E` / `T`.
- The store sends base BPM (`postBpm`) and multiplier (`postSpeed`) separately. Snapshots store the base BPM.

The effect timeline playhead (plan §4.4) reads `EffectEngine.clockAt()` (see Tempo layers): beat-unit layers follow `beatTime` (E), ms-unit layers `speedTimeMs` (T) — the same clocks the engine renders chasers and effects with.

## Effect timing (ABI 2)

Steps (chasers), motion and texture share one timing model (`timing.rs` ⇄ `app/utils/effects/timing.ts`, effect-editor plan §2.3):

```
clock  = beatTime + beatOffset (beat mode) or speed time T (time mode)
length = speed length (beatValue / timeMs); steps: sum of the step lengths
c      = clock mod cycle                     (cycle 0 = no common restart)
n, p   = floor(c / length), frac(c / length)
loop → p   pingpong → n odd ? 1 − p : p   once-hold → n ≥ 1 ? 1 : p
```

`cycle` is the effect's common restart length per unit: the longest *non-empty* layer of that unit (steps only while playing with ≥ 2 steps, motion/texture only with elements; `effectCycle` in timing.ts). The host writes it into `ChannelChaserConfig.cycle` (unit of `stepDuration`); `buildEffectsBin` computes it for the motion and texture timings (steps read from the chaser of the effect's first category channel). Layers of different units run separately.

Chasers: `stepLengths[i]` (in `stepDuration`'s unit; missing = `stepDuration`) give each step its own length; the step at `p × total` is shown, fading in from the previous step in play order (loop wraps; pingpong/once-hold have no fade source at the section edge; steps without length are skipped). Beat-mode chasers now count on the beat clock (`beatTime`, continuous across tempo changes) instead of `timeMs × bpm`, and step 0 starts at beat 0 (before ABI 2 the fade-in target was the *next* step, i.e. every step was shown one slot early). Elements (segments, textures) map `start..end` onto `p` (half-open, a window ending at 1 includes 1). `infinite` is gone: the wire id 2 parses as a beat length of 0 (static).

## Plugin runtime

Plugins are content-addressed packages (`sha256:` over manifest ‖ wasm ‖ ui). The worker loads modules by hash (`plugin-load`); the modifiers packet references plugins by index into a per-packet plugin table sent alongside (`modifiers-sync`). `WorkerPluginBridge` keeps one `PluginInstance` (from `@pixelmapper/plugin-toolchain/runtime`) per modifier instance, calls `pm_prepare(params)` when params change and `pm_render(ctx, samples, count, out)` each frame.

**Chunked frames (ABI 11 work, both runtimes):** a frame with more samples than `RENDER_CHUNK_SAMPLES` (16,384; `RuntimeConfig::chunk_samples` natively) calls `pm_render` once per consecutive chunk with the same ctx (rewritten before each call), so the host buffers in plugin memory stay ≈ 1.3 MB and any sample count fits the 16 MiB cap (before: every built-in trapped from ~200k samples). `EffectEngine` still makes one `runtime.render(...)` per instance and frame. Result-identical because the SDK's `pm_render` is a plain per-sample loop over `Modifier.render`, which must be pure (ADR §6.6; the toolchain always exports the SDK's `pm_render`); the six built-ins keep no state across samples (verified by `chunk_tests.rs` / `runtime-chunks.test.ts`: 1M samples, bit-identical for different chunk sizes). The budget is one per frame, `50 000 + 2 000 × count`, shared by the chunks (each extra call costs the few units of `pm_render`'s own entry); the runaway deadline stays per call.

Safety (ADR §6.7): modules may only import `env.memory`, `env.abort`, `pm.budget`, `pm.log`; the toolchain instruments every loop and call with a budget counter (`pm.budget`), so an infinite loop traps instead of hanging; memory is capped at 256 pages. Traps, aborts and budget overruns post `plugin-error` to the main thread (toast) and disable that instance only. A worker that stops producing frames altogether is killed by the watchdog (above).

### Native plugin runtime (`WasmtimeRuntime`, ADR 0005 D7)

For the native engine host (desktop, ADR 0005 P5) `rs-engine-core` has a second `ModifierRuntime`: `runtime_wasmtime/` behind the cargo feature `native-runtime` (wasmtime 47, features `cranelift` + `runtime` + `std` only; the dependency is declared for non-wasm32 targets, so `bun run build:wasm` is unaffected). It mirrors `WorkerPluginBridge` + `PluginInstance` exactly:

- **Imports / ABI:** only `env.memory`, `env.abort`, `pm.budget`, `pm.log`; `pm_abi_version() == 103`; buffers through `pm_alloc` with the same region growth (`max(16, slots, 2 × cap)`), order and f32 layout as the JS runtime. Any change to `packages/plugin-toolchain/src/runtime.ts` MUST be mirrored in `runtime_wasmtime/instance.rs`.
- **Budget:** start code 1 000 000, `pm_prepare` 50 000, `pm_render` 50 000 + 2 000 × samples per frame (shared by its chunks), `pm_alloc` unlimited (`RuntimeConfig`). The counter runs inline in the plugin: before compiling, `budget_inline.rs` rewrites the module (wasmparser → wasm-encoder) so it imports the store's budget global (`pm.__budget_left`, mutable i64) and every direct `call $pm.budget` becomes `if left > 0 { left -= 1 } else { call $pm.budget }`. `pm.budget` itself is the host function `host_budget` with the same counter, reached only when the global is used up (take the next batch of a shared frame budget, or fail with the `budget` trap); units, failures and log marks are those of a per-call counter, i.e. of the JS runtime. Only modules whose imports are all allowed and whose `pm.budget` is `[] -> []` are rewritten (all built-ins, test `every_built_in_plugin_gets_the_inline_counter`); anything else compiles unchanged and calls `host_budget` per unit. Before: a per-store wasm counter instance (one cross-instance call per unit, ≈ 15 % of a plugin frame), before that a host call (≈ half).
- **Compilation:** Cranelift with `compiler_inlining(Yes)`: the SDK's `pm_render` loop inlines `Modifier.render` and its helpers (no call, prologue and epoch check per sample; same float operations). Bounds checks are elided by wasmtime's default 4 GiB reservation + guard pages (64-bit host), NaN canonicalization is off (default).
- **Memory:** imported memory with the module's minimum and max 256 pages, plus a `ResourceLimiter` that refuses growth beyond the cap.
- **Runaway guard:** epoch interruption (guard thread, 10 ms tick, 1 s per `pm_render` call, i.e. per chunk, by default) catches code that is not instrumented; it is defence in depth, the budget stays the primary limit.
- **Failures:** trap / abort / budget / timeout → `RuntimeError::Trap`, the instance is dropped and `RuntimeEvent::PluginError { instance, hash, message, reason }` goes to the event sink (default: `eprintln!` with a `[pm-plugin]` prefix). `pm.log` becomes `RuntimeEvent::PluginLog` (10 per plugin per second). Events are delivered after the call, outside the runtime lock.
- **Parallel frames** (`runtime_wasmtime/parallel.rs`): when the engine renders on the pool (`parallel`) and a frame has ≥ `parallel_min_samples` (8,192) samples, its chunks (≈ 4 per pool thread, 2,048–16,384 samples) are claimed in order by the instance and up to pool threads − 1 *helpers*: further instances of the same module, created lazily on the first such frame, prepared with the same params and re-prepared on the next frame after every `prepare` (their start / prepare logs are dropped). Each has its own store, so the 16 MiB cap and the 1 s runaway deadline stay per instance and per call. The frame budget is one atomic pool the stores draw from in batches of 16,384 units. Every chunk records its units used, its failure and its logs (with the units used when written); walking the records in chunk order with the serial remaining budget yields exactly the serial outcome: the first chunk that failed or that needs more than is left decides (one `PluginError` with the serial reason and message, logs only those a serial call reaches); a chunk whose member ran dry while the serial call still had budget (batches held by others) is completed serially from there with the exact rest. Failed helpers are dropped; on any failure the instance is dropped as before and its output is not blended. Release, suspension, unload, plugin swap and `retry_disabled` drop or re-prepare the helpers with the instance. `render` (direct callers, tests) stays serial. *Contract* (unchanged from chunking, ADR §6.6): `render` is pure in (params, ctx, sample) and writes every output; values derived in `pm_prepare` from the params are fine, state kept across `pm_render` calls or unwritten outputs make results depend on chunking and thread count. The six built-ins and the SDK keep it (prepare-time caches only; color-adjust's module scratch `Vec3`s are written before each read). The browser runtime stays single-threaded; observable results are the same (`tests/threads.rs`, parity).

Host API (P5 builds on it). `WasmtimeRuntime` is a cheap `Clone` handle: keep one, box another into the engine.

```rust
let rt = WasmtimeRuntime::new()?;                 // or with_config(RuntimeConfig { .. })
rt.set_event_sink(|e: RuntimeEvent| { /* → plugin-error / plugin-log */ });
let mut engine = EffectEngine::with_runtime(Box::new(rt.clone()));
// modifiers sync: compile what is not cached (by hash), table = blobs in order
rt.sync_plugins(&[PluginBlob { hash: "sha256:…".into(), wasm }]);
engine.dispatch_bin(0x16, &modifiers_payload);
// finer-grained, like the worker messages:
rt.load(hash, &wasm)?; rt.unload(hash); rt.set_table(&hashes); rt.set_suspended(&hashes);
rt.compile(hash, &wasm)?;                          // like load, but without holding the runtime lock (other thread)
engine.retry_disabled();                           // after late loads / un-suspending
```

**Parity (ADR 0005 D9):** `rs-engine/core/tests/parity.rs` replays the golden fixtures in `rs-engine/core/tests/fixtures/parity/` (one scenario per built-in plugin plus a stack of all six with a mid-sequence param change, removal and plugin swap; 120 frames at a fixed 16 ms clock) through `EffectEngine` + `WasmtimeRuntime` and requires every DMX frame to match byte for byte. The fixtures (packets, expected DMX, and the plugin wasm they ran) are produced by the WASM engine + JS bridge in `app/utils/engine/parity-fixtures.test.ts`, which also re-verifies them on every `bunx vitest run`. Regenerate after packet-format, engine or built-in plugin changes:

```bash
bun run build:wasm && bun run build:plugins   # inputs
bun run gen:parity                            # rewrites tests/fixtures/parity/
cd rs-engine && cargo test --features native-runtime
```

## Native engine host (desktop, ADR 0005 P5)

In the desktop app the engine runs natively in `src-tauri/src/engine/` instead of the WASM worker: `rs-engine-core` (feature `native-runtime`) on a dedicated thread, with real-time sinks fed from that thread. No JavaScript is in the frame path. *Status:* done — the Rust side (P5a), the native serial ESP sink (P6) and the TypeScript host (P5b, [below](#typescript-host-taurienginehost-p5b)).

| Module | Role |
|---|---|
| `core.rs` | `EngineCore`: the worker's message handling + `renderFrame` (`set_bpm_at` → `set_wall_clock` → `render(elapsed, delta)` → final DMX, tempo layers, signatures). `tick` returns a `Frame<'_>` view that borrows the engine's `dmx_buffer` (no per-tick copy); sinks and the preview encoder read it in place. No thread, takes the wall clock as an argument. Keeps the replay cache (full packets in first-dispatch order, then the delta packets 0x1B / 0x1C in arrival order — a full 0x15 / 0x14 drops its deltas —, modifiers packet + table, tempo, speed) for `rebuild`. Deltas are never coalesced by the runner (`command::delta_base`). |
| `runner.rs` | The engine thread: drain commands (≤ 4 ms per frame, a state command directly followed by one of the same kind is skipped), render in `catch_unwind`, `SinkSet::submit`, maybe a preview, `sink.stats` every second, App Nap activity while sinks run. Large layouts run as layout jobs (below). |
| `timer.rs` | `FRAME_PERIOD` = 16 ms (as the worker's `setInterval(16)`), absolute deadlines, sleep until 1.5 ms before, then spin; a deadline missed by more than a period restarts the grid (`overruns`). `TimingStats` → `engine_timing`. |
| `activity.rs` | `NSProcessInfo beginActivityWithOptions:(UserInitiated \| LatencyCritical)` while ≥ 1 sink runs, ended when the last one goes; engine thread at user-interactive QoS plus the Mach time-constraint policy (period 16 ms, 5 ms computation; the kernel demotes the thread if a frame takes longer). `configure_engine_pools` (once, before the first frame): render pool = one worker per core (8 on an M3, efficiency cores included: plugin frames are compute-bound; measured in [performance-baseline.md](performance-baseline.md#heavy-show-limit-4-plugins-at-1m); `PM_ENGINE_THREADS` overrides, `default` keeps rayon's pool) at user-interactive QoS, background pool (2 threads, layout jobs) at utility QoS. The engine thread itself only waits while the workers run a parallel loop, so its time-constraint computation covers the serial parts (chaser timings, plugin calls of frames below the parallel threshold). |
| `preview.rs`, `ui.rs` | Binary previews + flow control (the encoded preview is the only DMX copy per *sent* preview — the Tauri channel takes an owned body — and frames that are not previewed cost nothing); a delivery thread moves previews/events from a bounded queue to the Tauri `Channel` (the engine thread never touches the webview). Events raised without a subscriber are kept (64) until the next `engine_subscribe`. |
| `sinks/` | `SinkSet` parses each `OutputSinkSpec` on its own. Native kinds (`NATIVE_SINK_KINDS`, TS mirror `app/platform/tauri/native-sinks.ts` → `isNativeSinkSpec`): `artnet` over `in-process` (P5), `serial-esp` with `esp-dmx` and `esp-color` on native port tokens (P6). Every other spec (`ws-frames`, `artnet` over WebSocket) → fatal `sink.error`; the TS host keeps those connectors on the legacy path. |
| `command.rs`, `ipc.rs` | Tauri commands: decode, queue, return (never wait for the engine). The thread starts on the first command. |

**Layout jobs.** A layout packet of ≥ 1 MiB (`LAYOUT_JOB_MIN_BYTES`, ~32k channels) is not applied on the engine thread: `EngineCore::stage` caches it for replay and returns a layout job with warm caches (`rs-engine-core` *Layout jobs*), which runs on the background pool in its own thread. Frames keep rendering the complete old layout meanwhile (no frame sees a half-built state). The runner polls the job at the start of every frame; it installs the result, then applies the engine commands that arrived meanwhile in their order (a superseding command replaces the last waiting one, like `drain`; host commands — sinks, acks, subscription — never wait). A job that panics or loses its thread is a dispatch panic: the engine is rebuilt from the replay cache, which already has the packet. At 1M channels the engine thread spends ~5 ms on the job (take + install) instead of ~45 ms dispatch + ~55 ms first frame; the new layout shows ~75 ms later (the build) instead of after a stall. Smaller layouts apply directly as before.

**Clock.** Wall clock = `Date.now()` equivalent (whole ms, injectable `WallClock` for tests); elapsed = now − epoch, delta = now − previous frame, exactly as the worker. Scheduling uses `Instant`.

**Commands.** Raw IPC bodies carry bytes, headers the parameters (like `midi_send`):

| Command | Arguments |
|---|---|
| `engine_subscribe` | `onMessage: Channel` → `{ abiVersion, framePeriodMs, previewMinIntervalMs, previewMaxInFlight }` |
| `engine_unsubscribe`, `engine_reset` | – |
| `engine_preview_ack` | `{ seq }` (cumulative) |
| `engine_dispatch` | body = packet payload (header stripped); header `x-packet-type` (`23` or `0x17`) |
| `engine_sync_modifiers` | body = 0x16 payload; header `x-plugins` = JSON array of plugin hashes (table order) |
| `engine_sync_effects` | body = 0x17 payload |
| `engine_load_plugin` | body = wasm; header `x-plugin-hash`. Compiled on a blocking worker, then queued (no frame stall) |
| `engine_unload_plugin` / `engine_suspend_plugins` | `{ hash }` / `{ hashes }` (empty = resume all) |
| `engine_set_bpm` / `engine_set_speed` / `engine_set_epoch` / `engine_align_beat` | `{ bpm }` / `{ speed }` / `{ epoch }` / `{ tapMs }` |
| `engine_request_signatures` | body = u32 LE (group, signature id) pairs; header `x-generation` |
| `engine_set_sinks` | `{ sinks: [{ connectorId, spec: OutputSinkSpec }] }` |
| `engine_timing` | → `{ frames, samples, p50Ms, p99Ms, maxMs, minMs, overruns }` or null |

**Channel messages.** Events are JSON objects shaped like the web host's `EngineEvent` (`plugin-error` with `instance` −1 for compile failures, `plugin-log`, `engine.failed`, `engine.respawned`, `sink.error`, `sink.stats`). Previews are `ArrayBuffer`s, little endian:

```
 0 u8 kind = 1 | 1 u8 version = 1 | 2 u16 flags (bit 0: signatures present)
 4 u32 seq            8 f64 elapsedMs        16 f64 wallMs (Date.now() of the frame)
24 f32 beatTime      28 f32 baseBeat         32 f32 speedTimeMs     36 f32 speed
40 u32 signature generation   44 u32 n = signature f32 count   48 u32 m = DMX length   52 u32 0
56 f32 × n signature values (NaN = unavailable)   56 + 4n: u8 × m final DMX
```

**Preview pacing (D3).** At most one preview per 10 ms (below the 16 ms tick, so jitter never skips a frame) and at most 2 unacked; while 2 are in flight newer frames are dropped, not queued. The UI acks the newest preview it handled; an unacked preview is written off after 1 s. Two credits instead of the web's one cover the IPC round trip of the ack. Connectors without a native sink are fed from these previews by the engine store like on the web (one per engine frame while the UI keeps up); there is no separate full-rate path.

**Panics** (engine bugs; plugins trap inside wasmtime) → `engine.failed` (non-fatal, once per message), engine rebuilt from the replay cache → `engine.respawned { suspended: [] }`. After 3 failed frames in a row rendering pauses until the next engine command.

**Art-Net sink.** Reproduces the TS path (`ArtNetNodeConnector.sendFrame` → `WsBridgeBackend` → `DmxRouter` → `encodeFrameSet`): every route `{ universe, target: { nodeId | ip, portAddress } }` gets a stable route id per distinct target (over all connectors; a target listed twice carries its last universe), the table goes to the bridge as `dmxRoutes` before the next frame set whenever it changes or a session is new, and every frame becomes one frame set with each route's 512 slots (universes past the frame skipped) and the spec's ArtSync flag. One client session on the in-process bridge core (`ArtNetBridge::bridge()`, shared with `artnet.rs`) serves all Art-Net sinks; the bridge's `DmxRouter` limits each route to the node's RefreshRate and refreshes idle routes every second. The engine thread writes the frame set into a latest-wins slot that a Tokio task drains (an unconsumed, replaced frame counts as a drop). Per tick nothing is allocated: the frame-set plan (route ids, source offsets) is cached per route table and DMX length, the frame set is written in place into a reused buffer (byte-identical to `encode_frame_set`), and buffers come back from the slot (replaced frames) and from the task, which keeps `Bytes` handles of the last frame sets it handed over and recycles each once the bridge has released it (`DmxRouter` keeps slices of the latest sent/pending data per route). `RouteTable::rebuild` is linear (hash index, id bitset; ids as before: first free id after a cursor, wrapping). With all 65,535 ids in use, further targets are skipped and every connector gets a non-fatal `sink.error`. The slot holds no table until the first `set_specs` (a session that starts earlier sends none, instead of an empty `"routes":` the bridge refused). Bench (`tests/output_bench.rs`, `--release -- --ignored output_bench`, 1,960 universes / routes): submit p50 23–24 µs / p99 37–60 µs, 0 allocations per tick (before: p50 34–50 µs / p99 108–133 µs, 21 allocations, ~1.2 MB; a frame set the bridge still holds costs one fresh buffer); route table rebuild ~1.5 ms first, 0.2 ms unchanged (before 4.7–9.5 ms / 3.3–5 ms). `sink.stats.fps` = frame sets handed to the bridge (≈ 62.5), before the bridge's per-node limit. Removing one connector's spec re-sends the reduced table (the bridge drops those routes and their refresh); removing the last Art-Net spec closes the session, so no orphaned refresh keeps a second source alive at the node.

**Serial ESP sink (P6).** `sinks/serial_esp.rs` + `esp_protocol.rs` + `serial_port_writer.rs`. `esp_protocol.rs` is a byte-exact port of `protocol.ts` and of the connectors' legacy per-frame logic: `esp-dmx` sends one `TYPE_DMX_FRAME` per spec universe (in order, duplicates twice, universes past the rendered frame skipped; universes outside 1–255 never go out — they do not fit the firmware's universe byte — and are reported once per spec as a non-fatal `sink.error`; the map holds only universes 1–255, at most 255 entries; same rule as `isEspUniverse` / `espUniverseMap` of the connector), preceded by `TYPE_UNIVERSE_MAP` of all spec universes whenever that list differs from the one last written to this port, and only in a frame that sends at least one universe (as `EspSerialConnector.sendFrame`); `esp-color` sends `TYPE_COLOR_CMD` of the fixture's R/G/B/dimmer (missing channel 0, missing dimmer 255) on change or after `heartbeatMs` (as `EspNowBridgeConnector.onEngineState`, on a monotonic clock instead of the engine's elapsed time). Golden vectors: `sinks/esp_vectors.json`, generated from `protocol.ts` and the real connectors by `extensions/connector-esp/sink-vectors.test.ts` (`PM_WRITE_ESP_VECTORS=1` to regenerate), replayed by `cargo test`.
- *Port token.* `portToken` = `native-serial:<handle>` on desktop: the Tauri serial API sets `SerialConnection.portToken` (API 1.9) from the handle `serial_open` returned and `SerialPortConnector` uses it instead of its own `<id>#<n>`. `SerialPorts::writer_by_token` resolves it; handles are never reused, so a reopen yields a new token and a stale one never resolves. An unresolvable token (closed, unplugged, a web token) is a fatal `sink.error`.
- *Writer thread.* The engine thread only encodes and puts the frame into a one-entry slot per connector (latest wins, a replaced job is a drop); a dedicated thread per port writes it with `SerialWriter::write_all`, under the port's writer lock, so frames never interleave with the connector's own writes (version requests, OTA). The universe-map state lives in that thread, so a dropped frame never loses a pending map. `Closed` (port closed or unplugged) → one fatal `sink.error`, the thread ends and the sink stops counting as active (App Nap, stats); other write errors (timeouts) → one non-fatal `sink.error` per streak, counted as drops. A spec update with the same token keeps the thread; a removed spec (connector closed, `outputSink()` null while flashing) drops it: the pending job is discarded and nothing is written after the write in progress (the firmware ignores DMX frames during OTA anyway). The thread is not joined, so removal never waits for a blocked write.
- *Not native: `ws-frames`.* The strip node firmware (`pio-ws`) pushes the binary data of *all* WebSocket clients into one shared byte ring with one parser and resets it when any client disconnects; a native data client next to the connector's own socket (version requests, logs) could interleave partial packets or cut a frame. The connector keeps its socket and the legacy path on desktop; doing it natively needs either the node to accept a dedicated data client or the connector to hand its socket to the engine.

**Measurements** (debug build, M-series Mac, load average 4–20 from parallel builds): frame interval p50 16.000 ms, p99 16.000–16.002 ms, max 16.003 ms over 250 frames (time-constraint policy; without it p99 was 18–21 ms under the same load). Art-Net end to end against `pmnet sim` (`tests/artnet_e2e.rs`, real `PixelmapperNetBackend` over UDP): the node receives 42–42.3 ArtDmx/s idle and 42.0–42.3/s while two threads flood ~17 000 commands/s into the command layer (the bridge's 44 Hz limit on Tokio's ms timer); engine frame interval max 16.00 ms during the flood. Parity: all 840 fixture frames match the WASM engine through `EngineCore`, and through the running thread. Serial end to end over a pty (`tests/serial_e2e.rs`: the slave registered in `SerialPorts` like a connector's port, the master decoding packets as the ESP): 62.6 DMX frames/s idle and 62.3/s while two threads flood ~17 000 engine commands/s and a third writes a version request to the same port every millisecond; 0 bytes outside well-formed packets, every connector write arrives intact, the universe map once, `sink.stats` fps 62.5 with 0 drops; writing stops within one stats window after the spec is removed, closing the port gives one fatal `sink.error`; `esp-color` sends the first color plus one heartbeat per `heartbeatMs` on a static frame.


### TypeScript host (`TauriEngineHost`, P5b)

`app/platform/tauri/engine.ts` implements `EngineHost` over the commands above; the Tauri `#platform` exports it as `createEngineHost()`, so the WASM engine worker is never started in the desktop app (main-thread `rs-engine-core` uses — preview observations, version previews — are unaffected).

| File | Role |
|---|---|
| `engine.ts` | `TauriEngineHost`: start-up, handshake, command encoding, channel routing, plugins, sinks. |
| `engine-commands.ts` | `CommandLane`: one engine command in flight at a time. Tauri runs `async` commands as separate tasks, so back-to-back `invoke`s could reach the engine out of order (a stale override winning, a dispatch before `engine_reset`). A state command queued directly behind one of the same key (packet type, modifiers, bpm, signatures, sinks) replaces it — the engine thread's own rule. Plugin loads (the command waits for the compile) and preview acks (cumulative, stale ones ignored natively) bypass the lane; an unload waits for a running load of the same hash. |
| `engine-preview.ts` | Decoder of the binary preview (`DataView` header; signature values copied into an aligned buffer; the DMX is a view into the channel's `ArrayBuffer`, which nobody else holds — no 1 MB copy per preview). |
| `engine-canvas.ts`, `engine-canvas-worker.ts` | `PreviewCanvasHost`: the editor canvas. A webview worker that loads only `rs-engine-canvas` (created on the first `canvas.init`), takes the same `canvas.*` messages as `engine-worker.ts` and draws the latest preview at most once per animation frame (`frame` message, DMX copied and transferred; previews arriving while it is behind are skipped); `capture` redraws the latest preview and encodes PNG (agent screenshots). Canvas state is cached per message type; on `engine.respawned` the worker is replaced and `FixtureCanvas` transfers a fresh `OffscreenCanvas` (generation bump). |
| `native-sinks.ts` | `isNativeSinkSpec` (mirror of Rust `NATIVE_SINK_KINDS`). |

- **Handshake:** `engine_subscribe` → `abiVersion` must equal `ENGINE_ABI_VERSION`; a mismatch (or a missing command, i.e. an old binary) is a fatal `engine.failed` (`abi` / `load`) like the worker's, `ready` stays pending and further commands are dropped.
- **Previews:** each one goes to the `onPreview` listeners (UI, live hub, legacy connectors), then to the canvas worker; the ack follows in a `finally`, so the engine sends the next preview only after the main thread handled this one. A busy main thread therefore only freezes previews and the canvas, never output.
- **Sinks:** `setSinks` forwards only specs passing `isNativeSinkSpec` (Art-Net over the built-in bridge, `serial-esp` on a `native-serial:` port); `supportsSink` uses the same predicate, so `OutputRouter.running()` takes exactly those connectors off the legacy `sendFrame` / `onEngineState` path — no frame goes out twice — and everything else (`ws-frames`, WebSocket Art-Net, web port tokens) stays legacy instead of ending in a fatal "not supported" `sink.error`. `openSinkSocket` is not implemented (connectors keep their own sockets).
- **Page load:** the native engine and its sinks outlive the page. A new host subscribes, then sends `engine_reset`, bpm 120, epoch = now, speed 1, `engine_suspend_plugins([])`, empty signature requests and `engine_set_sinks([])` (a fresh worker's state); the store's dispatch bookkeeping starts empty, so the next dispatch carries the full state, plugins are loaded again (`hasPlugin` is per page; compiles are cached natively by hash) and the `OutputRouter` sends its sinks. `pagehide` → `engine_unsubscribe` (the native page-load hook unsubscribes as well).
- **Measured** (debug build via `tauri dev`, M-series Mac, Art-Net connector with a manual target 127.0.0.1, counted by a UDP listener at 127.0.0.1:6454 — `pmnet sim` cannot share port 6454 with another running app): 41.5–41.7 ArtDmx/s visible, hidden (`document.hidden`, app hidden via System Events), main thread blocked 10 s, and hidden + blocked (41.5/s, max gap 54 ms); `sendFrame` of the Art-Net connector was never called while its native sink ran; 62.6 previews/s also with the window hidden; `engine_timing` p50/p99 16.00 ms, max 16.002 ms, 0 overruns over the whole session. Page reload: output continues until the new page's reset (≈ 1 s), then ≈ 90 ms black and a 212 ms gap while the sink set is rebuilt. The editor canvas capture showed the same colors as the engine DMX.

## ABI v1 … v1.3

Exports: `pm_abi_version() → 103` (v1.3; major × 100 + minor — the host loads only this version), `pm_alloc(bytes) → ptr`, `pm_prepare(paramsPtr, count)`, `pm_render(ctxPtr, samplesPtr, count, outPtr)`.

| `FrameCtx` (f32 index) | | `Sample` (f32 index) | |
|---|---|---|---|
| 0 | timeMs (shared clock) | 0, 1 | x, y (normalized world) |
| 1 | beatTime | 2 | phase (cycles; legacy = timePhase − spatial) |
| 2 | bpm | 3, 4 | groupIndex, groupCount (targeted fixtures) |
| 3 | phaseSpeed (cycles/s) | 5, 6 | headIndex, headCount |
| 4 | arity (1 / 3 / 2) | 7 | seed (24-bit) |
| 5, 6 | seedLo, seedHi (instance) | 8–10 | base0..2 (working values before this modifier) |
| 7 | strength (informational) | 11, 12 | channelSeedLo/Hi (scalar) |
| 8 | timePhase (v1.1) | 13 | spatial (v1.1) |
| 9 | rankCount (v1.1) | 14 | rank (v1.1, −1 = none) |
| 10 | distGroupCount (v1.1) | 15 | distGroup (v1.1, −1 = none) |
| 11 | spread (v1.2: 0 same, 1 spatial 2D, 2 fixture by fixture, 3 within) | | |
| 12–15 | Spatial 2D handle origin x/y, end x/y (v1.2, normalized world) | | |
| 16 | worldAspect (v1.3: room width / depth) | 16 | z (v1.3: height, world units) |
| 17 | worldDepth (v1.3: room depth, world units) | 17, 18 | u, v (v1.3: 0–1 across the room) |
| 18 | metersPerUnit (v1.3) | | |
| 19 | reserved (0) | 19 | reserved (0) |

v1.1 and v1.2 were additive; v1.3 grew both buffers from 16 to 20 slots (breaking: plugins must be rebuilt). The *room* is the bounding box of all layout channel positions (`rs-engine/core/src/room.rs`, layout packet v3 carries `z` and `metersPerUnit`). Output: `count × arity` f32. Params: the manifest's params encoded in order (`PARAM_WIRE_SLOTS`: number/int/bool/enum/angle 1 slot, point 2, color 3, curve 128-entry LUT over its domain, gradient 33, steps 18, trigger 4 — `pressed, pressedAt, releasedAt, clicks` with engine-clock timestamps that the host stamps on press/release; curve shapes with "auto" args resolve against the instance's rank count). Authoring details: [guides/authoring-content-plugins.md](guides/authoring-content-plugins.md).

## Main-thread previews

`app/utils/plugins/preview-pool.ts` runs the same plugins on the main thread:
- the endless strip (`renderStrip`: 256 virtual pixels with continuous `spatial`), recipe thumbnails and the Add-menu thumbnails;
- noise history traces (`renderTraces`);
- the version-history effect preview (`renderPoints`: one sample per fixture / pixel at its layout position with fixture rank and head index, distribution per point as in the engine; `PreviewOptions.instanceKey` gives the preview its own pool slot so it never shares state with the modifier card's instance — release it with `releasePreview(key)`; seeds come from the point index, not the engine's fixture hash);
- the canvas field overlay while dragging the distribution handle (`renderField`). It mirrors the engine's phase/seed computation and host mapping; a trapping plugin is marked broken there, the worker remains authoritative.

## engine-store.ts — packets and dispatch

The store builds binary packets when the model changes and dispatches only changed ones (revision counters):

| Input | Packets |
|---------|----------|
| fixtures (explicit flush / `markChannelsDirty` with changed fixtures, see state.md *Incremental engine sync*) | full layout (0x14) on list / patch changes, layout delta (0x1C) on moves; channels delta (0x1B) of the changed fixtures, full channels (0x15) on start, reset, patch conflicts or grown deltas |
| effects | effects (0x17) via `buildEffectsBin(effects, flatFixtures, groups, lookup)` → `engine.syncEffects(packet)`; also when the layout or an effect member's timing changed |
| global bases | channels (bases baked into unprogrammed channels by the sync) |
| `modifiers` | modifiers (0x16) + plugin table (rebuilt while any exist; an empty list once); ensures the referenced plugins are loaded |
| master / group levels, patch | intensity map (0x18) on patch / membership changes while something is dimmed (else empty), factors (0x1D) on level changes |
| `overrideMap` (written in place, revision) | overrides (0x19, `utils/engine/overrides.ts`) |
| `highlightedFixtureIds`, patch | highlight (0x1A, `buildHighlightSlots` → `encodeHighlight`) |

**Dispatch without rAF (ADR 0005 D8, P1).** A `flush: 'sync'` watcher on every packet input (the revision refs, levels, `overrideMap`, `highlightedFixtureIds`) schedules `dispatchChanged()` through `createMicrotaskCoalescer` (`utils/engine/dispatch-scheduling.ts`): all changes of one task go to the worker together in a microtask at the end of that same task, once per packet type, whatever wrote the ref (store action, watcher, live op, MIDI handler, timer). `subarray(5)` strips the 5-byte engine frame header (`u8 type; u32 length`, binary-protocol.md). Before P1 a `requestAnimationFrame` loop did this, which stopped in a hidden window and waited behind long tasks. `flushEngineOutput()` keeps its semantics — rebuild + immediate dispatch, leading + trailing throttle over one 16 ms window — but the trailing flush is a `setTimeout` (`createFlushThrottle`), and a call after the window has passed runs at once even when the timer is late; the old rAF-based throttle stalled every flush after the first one while the window was hidden. After `engine.reset()` (project load) `invalidateDispatched()` makes the next dispatch re-send every packet, including intensity, overrides and highlight.

**Pure consumer.** `engine.onPreview` (latest frame → `outputBuffer`, `bufferRevision`, live hub, and the legacy connectors via `sendFrame` / `notifyEngineState`, skipping `outputRouter.running()`) runs on the main thread (`onmessage`, so a busy thread delays it) and never modifies the frame. Overrides and the highlight are applied in the engine (D1). Real-time output does not pass through here (sinks in the engine host). See *Previews and the legacy path*.

**Long-task monitor (dev only).** `plugins/long-task-monitor.client.ts` → `utils/long-task-monitor.ts` logs main-thread tasks over 50 ms as `[perf] long task N ms (…)`, with the `trace()` measures (`utils/perf.ts`: packet builds, flushes) that overlap the task as a hint at the cause. It uses `PerformanceObserver` `longtask` where available (Chromium); WebKit / WKWebView has no `longtask`, so there a 20 ms `setTimeout` probe reports how late it fired (skipped while the document is hidden, where timers are throttled anyway). The layout / channels sync (`EngineSync`) sends full packets on its first run, so an empty project still gets a valid layout packet (`metersPerUnit`, count 0 — the engine accepts it with 0 fixtures). The packet caches start as valid empty packets, never as 0-byte payloads: the engine rejects truncated payloads (`dispatch` returns -1), and the worker reports a 0-byte payload as "empty packet (never built)" rather than a format mismatch. Results come back as previews (UI, live hub, legacy connectors), unchanged.

## Modifier instances (TS model)

`ModifierInstance` (`app/utils/engine/types.ts`, ADR §6.3/A20): `id`, `plugin` (hash), `signature`, `targetChannels`, `targetFixtureIds?`, `blendMode`, `strength` (0–1), `speed`, `distribution`, `params`, `view?` (view face, see *View faces*). Instances are plain JSON (cloned with `cloneModifier`); `createModifier(hash)` fills manifest defaults (params and `distribution.default`). On add (operations layer), the recipe matching the selection is applied and placed on it (`recipes.ts`). The modifier card UI (cards, recipe bar, Distribution section, canvas overlays) was removed in effect-editor Phase 1 (D2); modifiers remain an engine concept.

### Distribution

`Distribution` (`@pixelmapper/extension-api`): `scope` (across / within), `mode`, the gradient handle `origin`/`end`, `reverse`, `order` (explicit `ranks`, drawn `line`, `mirror`, `snap`), `grouping`, `withinOffset`. The UI shows one "Spread" dropdown (All the same · Spatial 2D · Fixture by fixture · Within each fixture); the handle is edited on the canvas, the order with one Reassign session (click fixtures or draw a line). Params with a canvas hint (`ui.canvas`: `point` / `radius`) get their own handles next to it, independent of the mode (`app/components/engine/canvas-hints/`).

| Mode | `spatial` per sample |
|------|----------------------|
| `none` | 0 |
| `linear` | projection of (p − origin) on (end − origin) ÷ length² (0 at origin, 1 at end) |
| `radial` | distance from origin ÷ handle length |
| `conical` | angle around origin relative to the handle, in turns |
| `order` | rank / rankCount (ranks resolved in TS by `resolveRanks`: explicit clicks, projection on the drawn line with a tolerance for roughly aligned fixtures, or the selection's main axis; `mirror` ranks by distance from the line start) |
| scope `within` | head / headCount (offset by the fixture's rank with `withinOffset: 'order'`) |

Grouping (recipes only) maps ranks to groups (`spatial = group / n`); `reverse` applies `1 − spatial` last. Order and within never depend on the handle.

### SpeedConfig

```ts
{ mode: 'time' | 'beat'; timeMs: number; beatValue: number; beatOffset: number }
```

`time`: phase = timeMs / speed.timeMs. `beat`: phase = (beatTime + beatOffset) / beatValue. A length of 0 (and the former `infinite`, wire id 2) is frozen at phase 0.
