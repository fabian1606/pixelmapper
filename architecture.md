# Pixelmapper Architecture

## Overview

Pixelmapper is a DMX lighting controller with a Nuxt 4 / Vue 3 / TypeScript frontend and a Rust engine compiled to WebAssembly. It is built as a **small core plus plugins** ([ADR 0001](architecture/adr/0001-extension-and-content-plugin-system.md), implemented):

- **Rendering runs in the browser** — the Rust engine (`rs-engine-core`) and the 2D canvas renderer (`rs-engine-canvas`) run as WASM inside a Web Worker (`app/utils/engine/engine-worker.ts`). Modifiers are sandboxed content plugins (AssemblyScript → WASM) executed by the worker's plugin bridge.
- **Everything specific is an extension** — controls (color picker, pan/tilt), fixture kinds (NeoPixel strip), outputs (ArtNet, ESP nodes) and hardware controllers (AKAI APC Mini mk2) are extensions. The core runs with zero extensions (`PM_NO_EXTENSIONS=1`, checked in CI).
- **Outputs are rendered frames** — connectors receive rendered universes/pixels; ESP32 devices are pure output devices. (This replaces the former principle "browser and ESP32 run the same engine".)
- **Web first, native where it pays off** ([ADR 0003](architecture/adr/0003-native-platform-layer.md)) — the web app stays a first-class target. Platform-dependent I/O (serial, MIDI, the built-in Art-Net bridge, native HTTP and bundled resources; later raw touch and the engine) goes through the `Platform` contract: host code imports `#platform` (resolved to `app/platform/web` or `app/platform/tauri` at build time), extensions call `getPlatform()`. Missing capabilities are `null` and degrade visibly (Art-Net falls back to `pmnet-bridge serve` over WebSocket). Host-only shell features (window chrome, the native menu bar with File/View commands and Open Recent, project file dialogs) come from `getWindowChrome()` / `getAppShell()` of the same `#platform` entry; the commands live in `app/composables/app-menu`.
- **Offline-first projects** ([ADR 0004](architecture/adr/0004-offline-first.md)) — a local `ProjectStore` (IndexedDB, `app/utils/persistence/project-store`) is the primary store; Supabase is a sync and collaboration layer. Every persisted change (history commands and persistent live-ops) goes through a local outbox with a client `changeId`; the sync engine (`app/utils/sync`) pulls remote changes, rebases pending local changes with a field-level 3-way merge (`app/utils/sync/merge`) and pushes them. The desktop app works fully offline (account optional, bundled OFL library and firmware); the web app keeps mandatory login and only guarantees that a dropped connection loses no data. Retries go through `app/utils/sync/connectivity.ts` (backoff, reconnect).
- **Planned targets:** a **Tauri 2** desktop app (native Rust engine, `wasmtime` modifier runtime, direct ArtNet; migration steps in ADR 0003 §4) and a backend render engine for generated visuals.

## Architectural Principles

1. **Small core, everything specific is a plugin.** The core MUST run and be usable with zero extensions installed. See [ADR 0001](architecture/adr/0001-extension-and-content-plugin-system.md).
2. **Two plugin kinds:**
   - **Extensions** — features of the software (controls like the color picker, fixture kinds like NeoPixel strips, connectors, hardware controllers, live widgets). Authored as Nuxt layers in `extensions/`, distributed as prebuilt ES bundles, trusted, always active when installed. They talk to the core only through `@pixelmapper/extension-api`: auto-slots from layout primitives, inherited domain scopes, replaceable `pm.*` inputs, commands, and an opt-in live-value channel.
   - **Content plugins** — code that shapes the visual output (modifiers now; shaders and visuals later). AssemblyScript compiled to sandboxed WASM, pure functions, content-addressed by hash, shareable and generatable at runtime. Built-ins live in `plugins/`.
3. **AI-first.** Every plugin surface is typed, self-describing (manifest `description`, param schemas) and validated by a standalone toolchain, so an AI agent can generate extensions (as code) and content plugins (live) safely. Generated references live in `docs/ai/`.
4. **Command pattern for every mutation** (undo/redo, persistence, live collaboration) — extensions included (namespaced `ext/name` commands).
5. **Rust orchestrates rendering**; modifiers run behind the `ModifierRuntime` trait (browser: JS bridge in the worker; Tauri: `wasmtime`).

## File Structure

```
pixelmapper/
├── aiBackendService/              # Express + LangGraph backend for AI tasks (fixture extraction/enrichment)
├── app/                           # Nuxt 4 / Vue 3 frontend (the core)
│   ├── components/
│   │   ├── engine/                # Workspace, sidebars, property controls, modifier stack, kind forms, commands
│   │   ├── live/                  # Live mode canvas + widgets (incl. generic controller twin)
│   │   ├── design/                # Universe inspector, patch table
│   │   ├── three/                 # 3D viewport + scene builders (body polylines/shapes for kinds)
│   │   ├── connectors/            # Generic ConnectorCard (status, settings slot, output mapping, logs)
│   │   ├── extensions/            # Install dialog, missing-extension gate
│   │   ├── primitives/            # Layout primitives with auto extension slots (PmPanel, PmPanelSection, …)
│   │   ├── pm/                    # Core defaults of the replaceable pm.* inputs
│   │   ├── extension-host/        # ExtensionSlot, Replaceable, ScopeProvider, choice dialog
│   │   ├── plugin-host/           # ParamForm (param schema → pm.* inputs), previews, iframe panels
│   │   └── ui/                    # shadcn-vue primitives (not replaceable)
│   ├── composables/extensions/    # provideScope/useScope, useExtensionContext, useReplaceable, useLiveValue, onFrame
│   ├── pages/                     # projects, editor, connections, extensions, dev/slots (slot catalog), dev/effect-editor (editor preview)
│   ├── plugins/                   # 00 extension host · 01 content plugins · 02 connectors · 03 bundle loader
│   ├── stores/                    # Pinia (engine-store = render loop & project state, connections, controllers, live)
│   └── utils/
│       ├── agents/                # AgentHost, MCP bridge client, guide topics (agent layer)
│       ├── extensions/            # registry, activation, slots, scopes, replacements, live hub, requires, loader + cache
│       ├── observability/         # event log, observe-lite (preview/live capture, features, report)
│       ├── operations/            # operations registry, read API, apply, core catalog
│       ├── engine/                # Fixture model, worker, serialization, modifier instances
│       ├── kinds/                 # Fixture-kind host: build application, world transforms, canvas primitives
│       ├── plugins/               # Plugin store (memory → IndexedDB → built-ins → Supabase), worker bridge, preview pool, create/import
│       ├── persistence/           # Snapshots, change log, `.pmproject` archives
│       ├── connectors/            # Connector registry + engine packet encoders
│       ├── controllers/           # Registry-driven controller catalog
│       ├── fixture-definitions/   # Definition keys, custom fixture accessor, definition resolution, mode changes, RDM lookup
│       └── ofl/                   # Open Fixture Library import
├── fixture-library/               # Pixelmapper's own fixtures in OFL layout, overlaid on ofl-data (web: server/utils/fixture-store.ts, desktop: ofl-bundle)
├── extensions/                    # First-party extensions (Nuxt layers; Bun workspace)
│   ├── color-picker/ pan-tilt/ connector-artnet/   # distribution set (layered into every build)
│   ├── neopixel-strip/ connector-esp/ controller-akai-apc-mini-mk2/   # catalog (installable bundles)
│   └── _debug-slots/              # dev-only slot labels (PM_DEBUG_SLOTS=1)
├── plugins/                       # Built-in content plugins (AssemblyScript): color-adjust, noise, sequencer, waveform, corner-wave, mirror-runner
├── packages/
│   ├── agent-kit/                 # @pixelmapper/agent-kit — operation/finding/expectation/observe types, AgentHost, MCP tools
│   ├── extension-api/             # @pixelmapper/extension-api — the only core surface extensions may import
│   ├── extension-build/           # Vite lib preset → ES bundle + extension.json
│   ├── mcp-bridge/                # pixelmapper-mcp: stdio MCP server ⇄ app over ws://127.0.0.1:7778 (ADR 0002 D16)
│   ├── plugin-sdk/                # @pixelmapper/plugin-sdk (AssemblyScript)
│   └── plugin-toolchain/          # compile → instrument → validate → hash (CLI + in-browser)
├── public/extensions/             # Built catalog bundles + catalog.json
├── docs/
│   ├── ai/                        # Generated API reference (d.ts bundles, index.json) — `bun run docs:ai`; skills/ (effect-authoring)
│   └── controller-designs/        # Design sources of controller layouts
├── evals/effects/                 # Effect acceptance scenarios (manual MCP runs)
├── rs-engine/
│   ├── core/                      # Engine, binary protocol, signatures, phase/beat clock, ModifierRuntime (wasm-pack → core/pkg)
│   └── canvas/                    # 2D renderer: generic kind primitives + handles (WASM only, wasm-pack → canvas/pkg)
├── src-tauri/                     # Desktop app (Tauri 2): native commands (built-in Art-Net bridge artnet.rs, midi.rs, serial.rs, net.rs HTTP/resources, menu, files, mcp), config, icons — ADR 0003
├── scripts/                       # dev, build-plugins, build-extensions, check-extensions, check-zero-extensions, generate-ai-docs, build-wasm, start-pmnet-bridge
├── artnet4-node-simulator/        # Dev-only Art-Net 4 node simulator with RDM devices + web page (`bun run dev --simulate`)
├── supabase/migrations/           # Database schema (005 content plugins, 006 extensions)
└── pio*/                          # ESP32 firmware (out of scope; must implement frames 0x21/0x22)
```

## Tooling

- `bun run dev` also starts the Art-Net bridge `pmnet-bridge serve` on :7777 (`scripts/start-pmnet-bridge.ts`: `PATH`, else `$PIXELMAPPER_HARDWARE_DIR/target/{release,debug}`; without a binary it prints how to build it and the rest keeps running). Standalone: `bun run pmnet-bridge [--mock]` ([connectors.md](architecture/connectors.md#bridge-in-development-plan-m34)). The desktop app has the bridge built in.
- `bun run dev --simulate` — also starts the **Art-Net 4 simulator** (`artnet4-node-simulator/`, standalone `bun run simulator`) and points the bridge at it only (`--udp-port 0 --broadcast 127.0.0.1:6455`; real nodes stay unreachable in this mode). The simulator is a separate layer that imports no app code: one node on udp `127.0.0.1:6455` (Port-Address 1, one RDM output port, generic ESTA `0x7FFE` / OEM `0x00FF`, node id `mac:02:50:4d:53:49:4d`) with RDM devices from the fixture library (`artnet4-node-simulator/rig.ts` `DEFAULT_RIG`: X-Tube 500/1000 bars, Robe Robin 300E Wash and MAC Viper Wash heads, ETC ColorSource PARs — all with RDM IDs, so the app's auto-match finds them), patched back to back from address 1. RDM: `DEVICE_INFO`, labels, `DMX_PERSONALITY(_DESCRIPTION)` (modes with `rdmPersonalityIndex`), `DMX_START_ADDRESS`, `IDENTIFY_DEVICE`, `DEVICE_LABEL`; everything else NACK `UNKNOWN_PID`. State is in memory (a restart resets it). The page (http://127.0.0.1:4100) draws each device from its DMX (pixels, CMY/RGB colour, dimmer, shutter, pan/tilt), flashes on identify, shows address/personality, and has a *Connected* switch per device that removes it from the TOD (unsolicited ArtTodData to every TOD requester) — for testing RDM add/remove. Desktop: `bun run dev:tauri --simulate` (`scripts/dev-tauri.ts`) starts the simulator next to `tauri dev` and sets `PIXELMAPPER_ARTNET_SIMULATOR=127.0.0.1:6455`, which the built-in bridge honours in debug builds only (`src-tauri/src/artnet.rs` `backend_config`). Check by hand: `pmnet --bind 127.0.0.1:0 --broadcast 127.0.0.1:6455 tod`.
- `bun run dev:tauri` / `bun run build:tauri` — desktop app (Tauri 2, `src-tauri/`; SPA build with the native `#platform`, ADR 0003). `cargo test --manifest-path src-tauri/Cargo.toml` tests the native commands.
- `bun run test` — Vitest (`vitest.config.ts` mirrors the Nuxt aliases `~`/`@`; `happy-dom` environment). Tests live next to the code as `*.test.ts`.
- `bun run test:e2e:artnet` — opt-in end-to-end test of the Art-Net plugin against the real `pmnet-bridge` + `pmnet sim` (`vitest.e2e.config.ts`, `*.e2e.test.ts`, needs the hardware repo; see [connectors.md](architecture/connectors.md#end-to-end-test-against-the-real-bridge-wp8)).
- `bun run typecheck` — `nuxt typecheck` (vue-tsc).
- `bun run typecheck:extensions` — vue-tsc over `extensions/**` and `packages/extension-api` (`tsconfig.extensions.json`; `nuxt typecheck` does not cover them). It also reports the app files the extensions' tests import, so judge it by the `extensions/` lines.
- `bun run lint` — ESLint import rules for `extensions/**`; `bun run check:extensions` — manifest/import/replacement checks for first-party extensions.
- `PM_DEBUG_SLOTS=1 bun run dev:nuxt` — includes the dev-only `_debug-slots` extension that labels every extension slot.
- `cargo test` in `rs-engine/` — Rust unit tests (core; canvas is wasm-only and built via `wasm-pack`).
- `bun run build:wasm` — builds `rs-engine-core`/`rs-engine-canvas` into `rs-engine/{core,canvas}/pkg` (aliased imports, not `node_modules`; `bun install` leaves them alone). `ensure:wasm` rebuilds only missing/stale outputs and runs before `dev`, `dev:nuxt`/`dev:tauri`, `build` and `generate`. The worker checks the engine's ABI version on start and reports a missing or mismatched build as a toast ([engine.md](architecture/engine.md#build-location-and-handshake)).
- `bun run check:optimize-deps` — boots `nuxt dev` (web and desktop flavour) with a fresh Vite cache, crawls the client module graph and fails when a dependency is only discovered at runtime (add it to `vite.optimizeDeps.include`; otherwise WKWebView gets "504 Outdated Optimize Dep" or two copies of Vue). Web and desktop dev servers use separate Vite caches (`node_modules/.cache/vite-web` / `vite-tauri`).
- `bun run check:zero-extensions` — builds without any extension (`PM_NO_EXTENSIONS=1`) and runs the zero-extension smoke test.
- `bun run build:plugins` / `bun run build:extensions` — compile built-in content plugins / build catalog extension bundles into `public/extensions/`.
- `bun run mcp` — `pixelmapper-mcp` stdio MCP server for Claude Code / Claude Desktop (`bun run mcp token` prints the pairing token); see [packages/mcp-bridge/README.md](packages/mcp-bridge/README.md).
- `bun run docs:ai` — regenerate `docs/ai/` (extension-API and plugin-SDK declarations, `index.json` incl. the operation catalog). The dev page `/dev/slots` lists every slot rendered in the session.
- Dev page `/dev/effect-editor` (dev only, no login): the real project editor (`components/engine/ProjectEditor.vue`) on a seeded local project with 12 RGB+dimmer pars in two rows (`utils/dev/effect-editor-seed.ts`); persists in IndexedDB like any local project, `?reset` re-seeds. `/dev/*` is excluded from the Supabase login redirect (the pages answer 404 outside `nuxt dev`).

## Documentation Map

- **Decisions:** [ADR 0001 — Extension & Content-Plugin System](architecture/adr/0001-extension-and-content-plugin-system.md)
- **Work plan:** [Plugin-system implementation plan](architecture/plugin-system-implementation-plan.md)
- **Decisions:** [ADR 0002 — Operations, Observation & Agent Layer](architecture/adr/0002-agent-and-operations-layer.md)
- **Work plan:** [Agent-system implementation plan](architecture/agent-system-implementation-plan.md) (interleaved with the ADR 0003 Tauri steps; MCP-first slice per ADR 0002 B12)
- **Agent layer (MCP)** — overview in the [section below](#agent-layer-mcp):
  - [Operations](architecture/operations.md) — registry, read API, transactions (`apply`), operation kinds incl. `action`, core catalog
  - [Observability (observe-lite)](architecture/observability.md) — `observe(request)`: headless-core preview of one modifier, live capture, features (range/color/temporal/spatial/radial/mirror), text report, expectation JSON paths
  - **Contract:** [MCP bridge WebSocket protocol](architecture/mcp-bridge-protocol.md) — `pixelmapper-mcp` ⇄ app (hello/semver, token + Origin, dynamic tool list, `call`/`result`, relay mode)
  - [Effect-authoring skill](docs/ai/skills/effect-authoring/SKILL.md) — AI workflow for spatial effects with controls (patterns, UI rules, verification, reference plugins)
  - [Effect acceptance scenarios](evals/effects/README.md) — target effects 0–6 with prompts, expected controls and `observe` expectations (manual runs)
- **Decisions:** [ADR 0003 — Platform Layer: Web First, Native Where It Pays Off](architecture/adr/0003-native-platform-layer.md) (Tauri 2, `#platform`, `getPlatform()`, migration steps)
- **Decisions:** [ADR 0004 — Offline-First Projects](architecture/adr/0004-offline-first.md) (local-first store, outbox, rebase + 3-way merge, optional account on desktop); package notes in [architecture/offline/](architecture/offline/) (`wp-p0`, `wp-merge`, `wp-store`, `wp-server`, `wp-tauri`, `wp-records`, `wp-sync`, `wp-account`)
- **Decisions:** [ADR 0005 — Real-Time Output Off the Main Thread, Native Engine](architecture/adr/0005-realtime-output-and-native-engine.md) (accepted and implemented 2026-11-10: output sinks in the engine host — worker on the web, native thread in Tauri; phases P0–P7). P1 and P2: the engine applies overrides/highlight; `EngineHost` (`createEngineHost()` from `#platform`, web host = worker) behind the `EffectEngine` facade; the UI reads coalesced previews; connectors declare `outputSink()` (API 1.8), collected by the `OutputRouter` ([engine.md](architecture/engine.md#engine-host-adr-0005-d4)). P3 (web): the engine worker runs the Art-Net (WebSocket bridge) and ESP strip sinks every frame on worker-owned sockets (`app/utils/engine/sinks/`, `sinkSockets` API 1.10 with control relays), legacy connectors (web serial, O1) read previews; Art-Net keeps 41 ArtDmx/s under 500 ms main-thread blocks ([engine.md](architecture/engine.md#output-sinks-adr-0005-d2-d5)). P5 (Rust side): the native engine host in `src-tauri/src/engine/` (engine thread with deadline timer and App Nap opt-out, `engine_*` commands, binary previews + events over a `Channel`, native Art-Net sink on the in-process bridge). P6: native `serial-esp` sink (ESP DMX nodes and ESP-NOW bridge on the connector's port, `native-serial:<handle>` port tokens, API 1.9); `ws-frames` stays on the legacy path on desktop. P5b: `TauriEngineHost` (`app/platform/tauri/engine.ts`) is the desktop `createEngineHost()` — the WASM engine worker no longer starts in the app, the editor canvas is drawn by `rs-engine-canvas` in a webview worker fed by previews, only `isNativeSinkSpec` sinks go native; measured 41.5 ArtDmx/s with the window hidden and the main thread blocked ([engine.md](architecture/engine.md#native-engine-host-desktop-adr-0005-p5)). P7: cleanup (debug probes, dead legacy code), legacy ↔ sink hand-over (`Connector.onSinkRunning`, API 1.11: the Art-Net connector releases its bridge routes so a node never sees two sources), `backgroundThrottling: "disabled"` kept for controller input / LED feedback and previews, not output ([connectors.md](architecture/connectors.md#output-sinks-adr-0005-d2))
- [Engine & Render Loop](architecture/engine.md) *(describes the pre-migration effect pipeline until plan P3.17)*
- [Binary Protocol](architecture/binary-protocol.md)
- **Work plan:** [Effect editor implementation plan](architecture/effect-editor-implementation-plan.md) — Steps · Motion · Texture layers, timeline overlay, chaser v2 and effects packet 0x17 (draft)
- **Work plan:** [Modifier UX implementation plan](architecture/modifier-ux-implementation-plan.md) — curve component, shared Distribution, recipes, Wave/Noise/Pattern/Color Shift redesign
- **Work plan:** [Art-Net 4 & RDM implementation plan](architecture/artnet-rdm-implementation-plan.md) — Pixelmapper Node, RDM discovery/patch of XBAR500 tubes (v1 = M6: device list, addressing, sync, status badge — [connectors.md › RDM devices](architecture/connectors.md#rdm-devices-plan-m6-v1); devices come into the project only through **Set up devices…** across all nodes: *Place* (device blinks → click its fixture, applied immediately, Next) and *Patch* (mode per model, raw-mode address grid, Auto-address in order / Fix overlaps around fixtures without RDM) — [RDM device setup](architecture/rdm-device-setup.md)); M7: node configuration in the node card, tube firmware updates (batch per node, per tube), RDM section in the fixture inspector — [connectors.md › Node configuration](architecture/connectors.md#node-configuration-plan-m73-d8), [› Tube firmware update](architecture/connectors.md#tube-firmware-update-plan-m74-d17), [› Inspector RDM section](architecture/connectors.md#inspector-rdm-section-plan-m72-d18); bridge `pmnet-bridge serve` in the browser and built into the desktop app (same Rust core, Tauri IPC instead of WebSocket), started on demand only; bridge contract (1.0.0 candidate, authoritative in `pixelmapper-hardware` `protocol/bridge-ws.md`, mirrored here and in `extensions/connector-artnet/bridge/`): [bridge WebSocket protocol](architecture/artnet-bridge-ws-protocol.md)
- [Modifier design principles](architecture/guides/modifier-design-principles.md) — what every modifier must satisfy (for people and automated agents)
- [Engine & Render Loop](architecture/engine.md) — worker, signatures, ModifierRuntime, ABI v1.3 (room coordinates, z, trigger params), distribution, previews
- [Binary Protocol](architecture/binary-protocol.md) — layout v2, `TYPE_MODIFIERS_BIN` v2 (distribution block)
- [Authoring extensions](architecture/guides/authoring-extensions.md) — task-oriented: controls, panel actions, kinds, connectors, controllers, widgets, commands (AI-ready)
- [Authoring content plugins](architecture/guides/authoring-content-plugins.md) — SDK, manifest, params, validation, custom panels (AI-ready)
- [Core Concepts: Fixtures, Channels, Beams](architecture/core-concepts.md)
- [State Management & Reactivity](architecture/state.md)
- [Connectors & Hardware](architecture/connectors.md)
- [UI & History](architecture/ui-history.md)
- [Live Collaboration](architecture/live-collaboration.md)
- [Extensions — how the extension host works](architecture/extensions.md) (registry, scopes, slots, `pm.*` replaceables, live values, requires, distribution)
- **Generated reference:** [docs/ai/](docs/ai/README.md) — bundled API declarations and `index.json` of contracts, scopes, slots and the operation catalog

## Glossary

| Term | Meaning |
|---|---|
| **Effect** | What the user programs for one channel category on a fixture set, one layer per effect: Steps · Motion · Texture (`Effect.layer` in `app/utils/effects/types.ts`). Keyed by `(category, layer, fixture set)`; a fixture belongs to at most one effect per (category, layer), so its motion and texture are chosen independently. Steps live on the channels (`ChannelChaserConfig`); a `steps` effect only holds the step gradients. A mixed selection shows one timeline group per effect ("Motion A", "Motion B", labelled by `utils/engine/fixture-set-label.ts`); a selected element focuses its group; a group's assign button (group icon in its label) lets canvas clicks add/remove groups or, with a double-click, single fixtures — removed fixtures return to the effect they came from (assign mode, `composables/effects/use-effect-membership.ts`). Project state `engineStore.effects`, edited with `SetEffect`, engine packet 0x17. Phase 5 data: step gradients `Effect.gradients` (pure edits `effects/gradient.ts`, baked into the step values by `effects/gradient-bake.ts` from `engineStore.bakeEffectGradients`, the one bake point), pattern order `MotionSegment.pattern` (unit group / fixture / head / space cell with a repeat per container; ranks resolved and folded in `effects/pattern.ts` + `pattern-units.ts` + `pattern-shapes.ts`, sent per fixture or per head), spot `width`, texture `area` and sparkle/strobe params. Canvas (`components/engine/canvas-tools/`): Gradient tool + ribbon overlay (Steps), Pattern tool, numbers and Reassign session (Motion), spot width handle, texture areas; edits that change baked step values commit through `composables/effects/use-baked-effect-edit.ts` (SetEffect + channel snapshot as one undo step). Plan: [effect-editor-implementation-plan.md](architecture/effect-editor-implementation-plan.md). |
| **Element blend** | Blend mode of a motion segment or texture against the elements in the timeline rows below it (`MotionSegment.blend` / `Texture.blend`, `ElementBlend` in `app/utils/effects/types.ts`; helpers in `effects/element-blend.ts`). Rows stack like layers, row 0 on top; the engine composites bottom → top (`rs-engine/core/src/blend.rs`, packet 0x17 v6 / ABI 9). Motion: Add (default), Union, Intersect, Subtract — Intersect / Subtract mask all concurrent segments whatever their row, Add / Union combine the content in row order from no light; textures: Multiply (default), Brighten, Darken, Override, starting from no change. A new concurrent element (texture, first segment of a view face) goes on top (row 0). The panel shows "Blend" while another element runs at the same time in another row (motion: as soon as there is a second segment, with a hint when the selected one only runs in sequence); dragging an element onto an occupied row inserts it above (dragged up) or below (dragged down) it (`moveElement`). Not between whole effects. |
| **Layer** | One of `steps`, `motion`, `texture` (`EffectLayer`), each with its own `LayerTiming` (today's `SpeedConfig` + playback loop / pingpong / once-hold) and editor tab. Layers with the same unit restart together (`ChannelChaserConfig.cycle`). |
| **Motion segment** | Element of the motion layer (`MotionSegment`): a travel / expand / rotate / pattern movement with an envelope over `start..end` of the section; it masks the intensity channels (gap = no light, empty layer = full light). |
| **Texture** | Element of the texture layer (`Texture`, first kind: native noise) that modulates the masked values over its `start..end` with a strength curve. |
| **Modifier** | A content plugin that changes channel values over time/space (`ModifierInstance`). Engine concept only since the effect editor (plan D2): out of the UI, old live modifiers are dropped on load, agent mutation ops are parked (D3). Phase 1 removed the modifier UI (modifier list and cards, Distribution section and canvas overlays, add/new-modifier and plugin-library dialogs, recipe bar/thumbnails, pinned modifiers incl. the snapshot field `pinnedModifiers`, and the `modifiers:*` extension slots); the plugin runtime, `TYPE_MODIFIERS_BIN`, `effectEngine.modifiers` and the operations layer remain. |
| **Signature** | The typed value tuple a modifier reads/writes: `scalar`, `rgb`, `panTilt`. Mapped to DMX channels by the core. |
| **Extension** | Trusted, installable feature package (Nuxt layer / ES bundle). |
| **Content plugin** | Sandboxed AssemblyScript/WASM package identified by content hash. |
| **Scope** | Typed, readonly domain object (fixture, channel, modifier, …) inherited down the component tree and visible to extensions. |
| **Slot** | Extension point auto-generated by a layout primitive; id = primitive id path + position, e.g. `properties/color:actions`. |
| **`pm.*` input** | Replaceable domain input (fader, color input, XY input, …) with a typed contract; also the UI kit for content-plugin params. |
| **Fixture kind** | Extension-provided fixture generator that compiles a config into channels, beams, body primitives and handles. |
| **Distribution** | How a modifier spreads over fixtures; shared by all modifiers. The UI calls it Spread: all the same, Spatial 2D (handle on the canvas), fixture by fixture (order numbers) or within each fixture. Produces `spatial`, `rank`, `distGroup` per sample. |
| **Rank / order numbers** | Position of a fixture in an order (clicked or from a drawn line); several fixtures may share one. |
| **`spatial`** | Per-sample position along the distribution: 0 at the origin / first number, 1 at the end / after the last. |
| **`timePhase`** | Temporal phase of an instance in cycles (one pass / step per unit). |
| **Recipe** | Manifest preset: a named, complete look (params, speed, distribution, strength). |
| **Profile / Motion** | Curves of Wave and Color Shift: what is lit over the distance / where it is during one pass. |
| **Curve shape** | Programmatic curve generator with args (each arg is a handle in `pm.curve`); extensions can contribute more. |
| **Composite editor** | One `pm.*` input bound to several params (e.g. the hue strip binds hue shift + range). |
| **Canvas hint** | `ui: { canvas: 'point' \| 'radius' }` on a param: a draggable dot (point param) or ring (number param around an anchor point) on the 2D canvas for the selected modifier, in any distribution mode (geometry in `canvas-hints/canvas-hint-geometry.ts`; the modifier handles component was removed with the modifier UI in effect-editor Phase 1, D2; guide: authoring-content-plugins.md "Canvas handles"). |
| **Endless strip** | Animated preview of a modifier on "infinitely many pixels", independent of the fixture count. |


## View faces

The 2D editor can show the rig from the six faces of a cube around the stage (`top`, `bottom`, `front`, `back`, `left`, `right`): orthographic projections of the true 3D head positions, so tilted fixtures (e.g. vertical bars on towers) can be edited and programmed. Each effect **element** (motion segment, texture, step gradient) and each modifier instance stores the face it computes in (`view`, missing = `top`, stored only when not top); the engine projects the heads onto that face and computes in 2D as before. One effect can mix faces (e.g. a top pattern in one row and a front travel in another row, running at the same time); there is still one effect per fixture and layer slot. A new element takes the current canvas face (`withFace` in `bound-views.ts`: canvas gestures, Gradient tool, timeline click / "+", panel "+", toolbar one-shots) and keeps it when its kind changes or it is split or copied. Plan and decisions: [architecture/view-faces-implementation-plan.md](architecture/view-faces-implementation-plan.md). In code the concept is called `ViewFace`, never "layer".

- `app/utils/geometry/fixture-world-3d.ts` — true 3D head positions (yaw, tilt, roll; `beamWorld3`), shared by engine packets, canvas and 3D viewport.
- `app/utils/views/view-faces.ts` — `ViewFace`, `project` / `unproject`, `rotateInView`; mirrored by `rs-engine/core/src/view.rs`.
- `app/utils/views/needs-view-switch.ts` — when the switch is offered (tilted/rolled fixtures, head height spread > 0.25 m, or any effect element / modifier / preset effect row element bound to a non-top face; `bound-views.ts` collects those).
- `app/stores/canvas-view-store.ts` — current face + one camera per face (UI state only: not saved, no history). `use-face-camera.ts` stores/restores the camera on a switch and fits the projected heads (`face-fit-points.ts`) on the first visit.
- `app/components/engine/canvas-tools/ViewCube.vue` — CSS-3D view cube at the top left of the canvas, mounted only while needed; click a face to switch. Shortcuts `view.top` … `view.bottom` (digits 1–6 by default, rebindable).
- `app/components/engine/composables/use-view-switch.ts` — visibility, fallback to `top` when the switch disappears, reset on project load, F1 (selecting a segment / texture, or a stop of a gradient, of another face switches the canvas there; only on a change of the focused element).
- Canvas (`EffectCanvasOverlay.vue`): glyphs, handles, areas, the gradient and the pattern extras show only for elements of the current face; the tools work in every face. Pattern numbers and "Lit at once" project onto the pattern segment's face; a texture's "In an area" default uses the texture's face. The timeline marks blocks of non-top elements with a small face label (`FRONT`).

## Presets, Variants & Groups

- **Presets** are snapshots of programmed channel values (incl. the steps' chaser timing) and effects for a set of fixtures, grouped into `PresetCategory` (color, movement, …) for display. A row with `effect` holds the motion + texture snapshot of one effect (`channels: []`, targets = the row's `fixtureIds`); applying a preset gives those fixtures that effect and takes them out of other effects of the category (`preset-effects.ts`). "One pass" of a preset in live mode = its longest effect or steps section (`preset-pass.ts`).
- **Preset variants** depend on a `basePresetId` and store only their *differences* (overrides). Applying a variant merges the base state with the overrides at apply time, so base edits propagate to all variants. Diffing and merging are pure functions.
- **Groups** (`SceneNode`s) organize fixtures hierarchically for selection and for applying modifiers to many fixtures at once.

## Live Buttons: Actions & Sections

A **live button** (canvas `button` widget or controller-twin pad) is set to either **Action** or **Section** (segmented control at the top of its sidebar panel).

- **Action**: the button runs a script, `actions: ButtonAction[]` on `LiveWidget` / `ControllerChildBinding`. Each action is *trigger → action → duration*:
  - Trigger: On press · On double press (2nd press within 300 ms; On press still fires on the first) · On long press (`hold`: time or beats, progress bar on the button) · While pressing · On release · Toggle.
  - Action: a `LiveMapping` (preset, global function incl. **Stop all**, page switch, position, channel, dimmer, effect param).
  - Duration (only for press / double / long / release, hidden when not changeable): Forever (default) · Beats · Time · Once (presets: one pass of the slowest modifier; it does not yet restart the animation at phase 0, see below).
  - Smart default: until the user picks a trigger, it follows the action (flash preset / blackout → While pressing, Stop all → On long press).
  - `mapping` is only used by sliders and faders now.
- **Section**: the button is a member of a `LiveSection` (membership lives in `section.members`). The section fills its buttons ("All presets", "Presets I pick", "Variants / Colors of the active preset") and has a `trigger`: On press, While pressing or Toggle. Exactly one member is active, because only one preset can be active (the old multi-select was dropped).
- **Appearance**: label (Action only; empty = first action's name), color (empty = preset color), look when active (full / blink / pulse) and inactive (dimmed / off / full). Per button with Action; once per section with Section (`section.color` / `section.appearance`). It drives the canvas color and the controller LEDs (quantized, deduplicated).
- **Runtime** (`composables/live-ops/button-runtime.ts`): `pressButton` / `releaseButton` map each action under a sub-key `${buttonKey}#${actionId}` onto the existing primitives: normal presets → `setActivePreset` (forever) or the flash stack (momentary), overwrites / globals → `applyMapping`, Stop all → clears presets, flashes, overwrites, speed and button state and broadcasts `engine.stopAll`. Reactive `running` / `longPress` state drives lit buttons and progress bars. Rules are pure in `utils/live/button-actions.ts`.
- **Input** (`inputs: InputBinding[]` on the button / pad): any number of outside inputs `{ source, address }` that press the button exactly like a click or pad hit (down presses, up releases), so every trigger works with them and section members press their slot. Play mode only (`use-button-input-triggers.ts`; a source is only listened to while a binding on the page uses it).
  - **Input sources** (`utils/live/inputs/`): each source implements `InputSource` (`id`, `title`, `learnHint`, `isAvailable`, `format(address)`, `listen('learn' | 'play', handler)`) and is registered in `registry.ts`. Built in: `key` (address `KeyboardEvent.code`; play ignores text fields and Cmd / Ctrl / Alt) and `midi` (address `MidiTrigger`, via `live-ops/midi-input.ts`). Bindings are matched by `bindingKey` (source + stable JSON of the address), so play mode and the panel never look inside an address. A new source (Stream Deck, OSC, …) is one more `InputSource` + `registerInputSource`.
  - **Panel** (`LiveInputList.vue`): "+" in the Input heading learns from whichever available source fires first; clicking a row re-learns it, right-click removes it; Escape / click elsewhere cancels.
  - **Controllers**: a twin control shows what it sends in hardware (`controls[].input`, an `InputBinding`, e.g. APC pad → Note 3 · Ch 1) read-only above its bindings. Input from where a controller claims (MIDI ports matching its `matches(port)`) carries `ownedBy` and belongs to that twin: play ignores it and Learn refuses it with a hint, so a controller's own pads never become free inputs.
- **Stop all** ends overwrites, flashes and the active preset in one step and outputs a single frame (`stopEverything` in `preset-activation.ts`). Ending the overwrites on their own first would briefly show the look under a held blackout.
- **Color override** (color wheel / color variants; `utils/live/preset-recolor.ts` `recolorPreset`, math in `utils/live/color-shift.ts`):
  - *Heads from the fixture layout:* RGB heads are the fixture's R/G/B channels grouped by `beamId`, not the preset snapshot. Presets only capture non-default channels (a magenta preset has no GREEN snapshot), so the recolor writes all three channels of every head (uncaptured ones start from their default) and gives them the timing of the head's longest chaser so steps stay aligned. Revert restores captured channels and resets the rest to default.
  - *Reference color:* the most vivid sample of the dominant hue across all heads and steps (brightest if achromatic) — not pixel 0 / step 0, which is often dark (sparkle, chases).
  - *Shift:* hue delta + saturation ratio (reference → picked color), applied identically to every sample; brightness is never changed (it is the preset's composition), white desaturates, achromatic samples in a colored preset stay.
  - *State:* the override is a fixture mutation; `color-override-ops.ts` tracks it in a reactive map per preset. Color wheel and variant slots display/compare that tracked override (`getEffectiveRGB` = override ?? natural), never read back fixture values.
  - Not covered: color from modifiers (Noise `colorVariation`, color-adjust, corner-wave), global WHITE/AMBER channels, global bases on all-zero channels.
- **Step back** (global function, `composables/live-ops/live-history.ts`): undo for the running show, separate from the edit undo (Cmd+Z). Before every *lasting* live change (forever action, toggle, Stop all, section press/toggle, color variant or color wheel, tap tempo series) `recordLiveStep()` stores the look: active preset, its color override (tracked in `color-override-ops.ts`), speed multiplier, BPM, latched button actions, lit section members. `stepBack()` restores the last look that differs from the current one (max 50 steps, per tab; restoring broadcasts like any live change). Momentary actions (held, timed) and fader moves are not recorded. Named "Step back" rather than "Oops": in grandMA, Oops undoes programming / command-line actions, not playback.
- **Beat** (global function `tap-tempo`, `composables/live-ops/tap-tempo.ts`): puts tap tempo on any button or controller pad; each press is one tap. Same rules as the Beat widget, with which it shares `applyTapBpm()` (series resets after 2.5 s, last 8 taps averaged, 20–300 BPM, one Step back step per series). The clock epoch is never re-anchored, so running presets keep going without a jump. Every tap instead nudges the beat grid onto itself (`engineStore.alignBeat`, live op `engine.beatAlign` for collaborators): the beat clock runs slightly faster/slower for 4 beats until the tap sits on a whole beat. Tapping, the BPM popup and the BPM display all work on the base tempo (the music). The speed multiplier stays applied on top and switches on the next common beat — see *Tempo layers* in [architecture/engine.md](architecture/engine.md)). Instant action, default trigger "On press".
- **Speed ×2 / ÷2 / reset** (global functions `speed-double`, `speed-half`, `speed-reset`; `composables/live-ops/speed-steps.ts`): instant buttons on the global `speedMultiplier`. ×2 / ÷2 multiply the current speed (freeze counts as 1×), clamped to the stepped fader's range ¼×–4×; quick presses in a row are one Step back step. Reset returns to 1× of the tapped BPM and ends latched speed buttons so none stays lit. All instant global functions are listed in `INSTANT_GLOBAL_FUNCTIONS` (`utils/live/button-actions.ts`): the button runtime handles them, `applyMapping` skips them.
- **Speed fader** (mapping type `speed`, sliders and controller faders; `utils/live/speed-fader.ts`): sets the global `speedMultiplier`, so the effective BPM stays tapped base BPM × multiplier and tap tempo keeps working. `speedMode`: `continuous` (½×–2×, exponential, 1× in the center with a small dead zone) or `steps` (snaps to ¼×, ½×, 1×, 2×, 4×). The knob on the canvas slider and the controller twin is drawn from the current multiplier, not the raw position, so it shows the snapped value and follows speed buttons / collaborators; the twin adds a readout ("½×") above the track. Only real multiplier changes broadcast `engine.speed`; fader moves are not recorded by Step back.
- **Master / group dimmer faders** (mapping types `master-dimmer` and `dimmer-group`; `utils/engine/intensity.ts`): an intensity layer in the engine, not channel writes. The engine store keeps `masterLevel` and `groupLevels` (per target `group:<id>` / `fixture:<id>`, last fader wins; runtime only, groups cleared on project load) and sends per-channel factors (master × covering groups) as `TYPE_INTENSITY_BIN` (0x18). The engine scales after chasers and modifiers, so DMX, 2D canvas preview and 3D all show it, and presets, chasers and color variants run unchanged underneath. Per fixture it scales the DIMMER channels, or — on RGB-only fixtures — all COLOR channels by the same factor (no hue shift). The group dimmer used to rewrite COLOR `stepValues` from a cached copy of the base values: stale after preset / color-variant changes (dragging restored old colors) and it collapsed chasers to one step. Knobs are drawn from `masterLevel`; master changes broadcast `engine.master`, group faders sync via `widget.slide`.
- **Selection in the controller twin**: the selected pad / fader gets a solid primary outline (like the canvas `ring-primary`); the section box stays dashed.
- **Twin repaint and LED feedback** ([ADR 0005](architecture/adr/0005-realtime-output-and-native-engine.md) P0): section slots of the whole page are resolved once per change (`resolvePageBindings` in `utils/live/section-bindings.ts`, shared computed `usePageBindings()`; each section ordered and resolved once, members looked up by key). Twin pads (`use-twin-pad-state.ts`) and canvas buttons (`useSectionBinding`) read from it; children / controls come from id maps. The twin's watchers (pressed, button runtime, sections, children) only request a part (`fill` / `label`), and one microtask pass (`createCoalescedFlush`) repaints fills, labels (re-wrapped only when the text changed) and LEDs, so one press is one repaint. The blink / pulse loop repaints only animated pads. LEDs go through `createLedFeedbackCache` (`utils/live/led-feedback.ts`): a state counts as sent only when the driver is `connected` and `sendFeedback` did not throw; the cache is cleared and every LED resent on mount, on a new driver and whenever the driver's status becomes `connected` (connect, reconnect, replug).
- **UI**: `LiveButtonPanel.vue` (Action | Section, Appearance group, Actions / Section group), `LiveActionList.vue` + `LiveActionCard.vue` (cards like modifier cards, "Add Action" below), `LiveDurationInput.vue` (SpeedControl-style mode button + value), `LiveButtonAppearance.vue` (label + "More"), `LiveSectionAssignment.vue` / `LiveSectionEditor.vue`.
- **Open**: "Once" starting at phase 0 needs a phase origin per modifier in `SpeedConfig`. That field would travel through the binary protocol (also read by the ESP32 firmware), so it is a separate step.

## Software Patterns & Guidelines

Complements `AGENTS.md` (code style) and ADR 0001 (plugin rules).

- **Modularity:** split large files into focused modules; keep UI and engine logic separate and bridge them with Pinia.
- **Pure functions for engine logic** (preset diffing, variant merging, requires bookkeeping, kind builds) — testable, side-effect free.
- **Composables** encapsulate UI logic and global UI state (`use-presets.ts`, `useGlobalContextMenu.ts`, …).
- **`v-model` components** use `defineModel()`.
- **Context menus** are global and programmatic: trigger with `@contextmenu.prevent="openMenu($event, options)"`, rendered by `GlobalContextMenu.vue` (in `app.vue`), state in `app/composables/useGlobalContextMenu.ts`. Options (labels, icons, callbacks) are defined at the trigger; extensions add items through `context-menu/<target>:items` slots.
- **Keyboard shortcuts** are bound by id: `useShortcuts([{ id: 'edit.undo', handler }])`. Every rebindable shortcut (label, scope `edit`/`design`/`live`, default keys) is listed in `app/utils/shortcuts/shortcut-registry.ts`; the current keys (defaults + per-device overrides in `localStorage` `pm.shortcuts.v1`) come from `app/composables/use-shortcut-bindings.ts`, edited in **Settings → Shortcuts** (`ShortcutsSection.vue`). Assigning a key removes it from shortcuts of overlapping scopes. Menu labels use `shortcutLabel(id)` so they follow rebinding. Fixed keys (the web fallbacks of the desktop menu in `app-commands.ts`, local tool keys like the 3D viewport) pass `keys` instead of an id.
- **Floating overlays** that must not close the sidebar are listed in `FLOATING_OVERLAY_SELECTORS` (`app/utils/floating-overlay.ts`).
- **JSDoc** on all major interfaces, classes and exported functions.

### Adding new features

1. **Decide core vs. extension vs. content plugin** (ADR 0001 §3): anything specific to a device, protocol or look belongs in an extension or a content plugin; the core only grows generic contracts.
2. **Implement** through commands for every mutation; extensions use only `@pixelmapper/extension-api`.
3. **Test** next to the code (`*.test.ts`), run the gate (typecheck, `bun run test`, lint, `check:extensions`, `cargo test`, build).
4. **Document** here or in the sub-documents; regenerate `docs/ai/` when the extension API or SDK changes.

## Own Fixture Library

`fixture-library/` holds fixtures Pixelmapper ships itself, in the OFL layout (`manufacturers.json` + `<manufacturer>/<fixture>.json`). It is overlaid on the OFL clone everywhere the library is read: the Nitro routes go through `server/utils/fixture-store.ts` (own files win, `manufacturers.json` merged per entry), the desktop bundle (`scripts/tauri/ofl-bundle.ts`) takes both dirs. Own fixtures therefore appear in the add dialog and take part in the RDM lookup like OFL fixtures.

**RDM auto-match:** a fixture is found for a discovered device when its manufacturer's `rdmId` equals the device's RDM manufacturer ID and its `rdm.modelId` the model ID; modes with `rdmPersonalityIndex` map personalities. `findFixtureDefinitionByRdm` (custom fixtures → `FixtureLibrary.findByRdm`) works on both platforms: the web asks `GET /api/fixtures/rdm`, the desktop reads the `rdm` table of the bundled index. To support a new device, add its JSON here with these IDs — no code changes.

Current content: the Botex X-Tube 500/1000 behind the Node's XB proxy (manufacturer `botex-xb`, RDM `7FF1`, models `0x50`/`0xB0`; personality 1 = 6/12 × RGB pixels).

## Custom Fixtures (SVG Based)

To support custom, highly visual, or non-standard fixtures, the architecture provides a Custom Fixture Editor.
- **Concept:** Users define a fixture visually by importing an SVG graphic.
- **Fixture category** follows the OFL category schema (`custom-fixture-types.ts`) and selects the canvas render mode (`single`, `bar`, `matrix`, `custom_svg`) and the shown settings (e.g. pixel density for `Pixel Bar`/`Matrix`). Generated, configurable fixtures (strips, matrices of arbitrary shape) are **fixture kinds** provided by extensions instead — see [authoring extensions](architecture/guides/authoring-extensions.md).
- **Head Mapping:** For `Custom SVG` fixtures, users can assign exactly one SVG element to each head (`head-1`, `head-2`, ...). The head count is manual in the sidebar, and assignment happens by selecting a head and clicking an SVG element in the canvas.
- **Persistence:** The uploaded SVG plus `head -> elementId` mapping is stored directly on the fixture JSON in `pixelmapper.customSvg`, then restored when editing again.
- **Architecture:** The editor is highly modular, located in `app/components/engine/custom-fixture-editor/`. It is split into specialized sub-components for header, canvas rendering modes, sidebar forms, and a detailed DMX channel/mode editor. State is centralized in the `useCustomFixtureForm` composable to ensure consistency across the wizard steps.
- **Rendering Robustness:** The editor renders custom SVGs as inline SVG nodes in the canvas (not via `foreignObject` HTML injection), improving compatibility for exported SVG files from design tools.
- **Integration:** The `CustomFixtureEditorDialog` provides a workspace where SVGs can be imported visually, parsed, and configured to generate standard `Fixture` objects (augmented with SVG definition data) before being injected into the main `FixtureWorkspace`.

### Channel Type Round-Trip

Custom fixtures store channels as OFL JSON (`availableChannels` / `templateChannels`). OFL uses a different capability vocabulary than the editor's internal `ChannelType` enum:

| Editor enum | OFL capability type | OFL color field |
|---|---|---|
| `RED` | `ColorIntensity` | `Red` |
| `GREEN` | `ColorIntensity` | `Green` |
| `DIMMER` | `Intensity` | — |
| `PAN` | `Pan` | — |
| … | … | … |

**Save path** (`buildOflFixture` in `custom-fixture-omapping.ts`): `editorTypeToOflCap()` translates editor enums → OFL types. If a channel has no user-defined sub-ranges, a default full-range capability is synthesized from `capabilityType` so the OFL JSON always carries a classifiable capability.

**Load path** (`initFromOflFixture`): `parseOflCapabilities()` calls `oflCapToEditorType()` to translate OFL types back to editor enums before storing them in `CapabilityRange.type`. This is the critical step — without it, `CapabilityRange.type` would hold OFL strings like `'ColorIntensity'`, which `editorTypeToOflCap` cannot handle, corrupting the next save.

**Idempotency:** `oflCapToEditorType` checks against `EDITOR_TYPE_SET` (all known `ChannelType` values) before translating. If the value is already an editor enum it passes through unchanged, making the function safe to call multiple times.

### SVG Workspace Overlay Rendering

Custom SVG fixtures are rendered as HTML div overlays (not on the WebGL canvas) in `FixtureCanvas.vue`. Key design decisions:

- **Positioning:** Each wrapper div uses `position: absolute` with world-coordinate `left`/`top` values. The parent container applies the camera transform (`translate + scale`) via inline style. The parent must **not** have `overflow: hidden` — SVG world coordinates routinely exceed the viewport's pixel size, and clipping at the parent's content box would hide fixtures at large world offsets.
- **Style precedence:** Many exported SVGs (Illustrator, Figma, Inkscape) carry inline `style="stroke:none"` or embedded `<style>` blocks. SVG presentation attributes (`setAttribute('stroke', …)`) lose to CSS. All stroke/fill overrides therefore use `el.style.setProperty(…, 'important')` to reliably win the cascade.
- **Init guard:** On first render (`wrapper.dataset.initDone`), a uniform `rgba(255,255,255,0.22)` stroke is applied to all shapes so they remain visible even when their fill is black. Subsequent frames only update DMX-mapped element fills.
- **DMX color application:** `applyDmxColorToSvgElement` also uses `style.setProperty('fill', …, 'important')` for the same CSS specificity reason.

### SVG-Based Head Position Calculation

For modifier fanning (sine-wave effects that spread phase across fixture heads), the engine needs accurate per-head world positions. Standard matrix fixtures use a uniform grid, but custom SVG fixtures can have arbitrarily shaped arrangements (circles, fans, irregular grids).

**Problem:** The OFL matrix always generates head positions from a uniform grid. A 12-head fixture arranged in a ring would appear as a straight row to the modifier engine, making directional fanning meaningless.

**Solution:** At save-time, `computeHeadElementCentroids()` (`app/utils/engine/svg-element-positions.ts`) uses the browser DOM to measure the true centroid of every mapped SVG element:

1. The SVG string is parsed and appended off-screen (fixed, 500×500, visibility:hidden)
2. `getBBox()` is called on each element — reliable for all shape types including `<path>`
3. Centers are normalized to [0,1] relative to the SVG's `viewBox`
4. The result is stored as `pixelmapper.customSvg.headPositions: Record<string, {x,y}>` in the OFL JSON

**Beam positioning in `fixture-factory.ts`:** When `headPositions` is present, `localX = (pos.x − 0.5) × 0.95` and `localY = (pos.y − 0.5) × 0.95`. The 0.95 factor keeps the outermost heads just inside the fixture's visual border. Without `headPositions` the classic uniform grid is used as fallback.

**`buildLayoutBin` is unchanged** — it always converts `beam.localX/localY` to `world_x/world_y` via the rotation transform, so modifier fanning automatically benefits from the corrected beam positions.

> **Note:** Existing fixtures need to be re-saved through the Custom Fixture Editor to have `headPositions` computed and stored.

## AI Backend Service (aiBackendService)

An Express + LangGraph backend uses LLMs to parse fixture manuals and extract physical dimensions, features and DMX mappings, feeding the result into the Custom Fixture Editor.
- **Endpoint:** `/extract-fixture` takes manual text (later OCR'd PDF).
- **LangGraph workflow:** a state machine (`ExtractionState`) runs the text through isolated nodes (`extractGeneralInfo.ts`, `extractChannels.ts`, `extractModes.ts`).
- **Typed output:** simple nodes use `withStructuredOutput`; nested arrays (channels, modes) use tool calling bound to Zod schemas (e.g. `OflChannelSchema`), which splits the context and keeps outputs strictly typed.
- **SSE streaming:** status messages stream to `CustomFixtureEditorDialog.vue` before the final assembled `OflFixture` is returned.
- The AI agent loop for generating plugins is out of scope of ADR 0001; it is the [agent layer](#agent-layer-mcp) (ADR 0002), built on the self-describing surfaces in `docs/ai/`. The in-app `fixture-definition` agent is planned to replace this service (ADR 0002 B9, plan A7.2).

## Agent layer (MCP)

External agents (Claude Code, Claude Desktop) read, change and verify the running app through MCP. Spec: [ADR 0002](architecture/adr/0002-agent-and-operations-layer.md) with amendment **B12** (MCP-first: the tool layer ships first; the in-app agent runtime A5 — providers, LangGraph, copilot UI — is deferred). Progress: [agent-system implementation plan](architecture/agent-system-implementation-plan.md).

```
Claude Code / Desktop ──stdio MCP──► pixelmapper-mcp (packages/mcp-bridge)
                                        │ ws://127.0.0.1:7778, token + Origin check
                                        ▼
                     App tab / Tauri webview: bridge client ("External agents")
                                        ▼
                     Tools (packages/agent-kit/src/tools, host-agnostic)
                                        ▼
        AgentHost (app/utils/agents/host.ts) ─► operations ─► apply → CompositeCommand → history
                                             └► observe (preview | live) ─► text report + JSON
```

- **Operations** ([operations.md](architecture/operations.md)): `app/utils/operations` — registry, `CoreReadApi`, transaction runner `applyOperations` (batch → one `CompositeCommand` undo step, `dryRun`, `verify` rollback, semantic diff, expectations) and the core catalog (`project`, `fixtures`, `nodes`, `groups`, `selection`, `channels`, `extensionData`, `modifiers`, `plugins`, `live`). Kinds: `query`, `mutation`, and `action` (`plugins.build` / `plugins.publish`: outside history, idempotent because content-addressed). Types and Zod schemas live in `@pixelmapper/agent-kit` (`packages/agent-kit`). `app/plugins/07a.operations.client.ts` registers the core catalog at boot. `modifiers.add` / `live.addPage` take an optional caller-chosen `id`, so an effect and its live page fit into one `apply` batch (one undo step). Mutations are logged with their actor in the event log (`app/utils/observability/event-log.ts`). Agent ergonomics (WP-L): `modifiers.add/update` `color` option, `dark-base` warnings (also in `observe`), left→right default direction with `spread.direction`, modifier views in the input vocabulary everywhere, compact apply results (summaries; `detail: "full"` for views) — see [operations.md](architecture/operations.md). Live buttons are scripts of `actions`: `live.addWidget` / `updateWidget` take `actions` / `appearance` / `inputs`, and translate a single `mapping` into one action with a trigger the button runtime can honour (trigger param → `hold`, bool latch → `toggle`); see *Live buttons* in [operations.md](architecture/operations.md).
- **Observe-lite** ([observability.md](architecture/observability.md)): `observe(request)` in `app/utils/observability`. `preview` renders one modifier instance per call through the real `rs-engine-core` WASM in a private headless engine; `live` captures real output via `liveHub` signature targets (DMX fallback); `sim` is not implemented. Features range/color/temporal/spatial/radial/mirror, compact text report, expectation JSON paths. Final fixes (WP-M): live captures every signature of the layers on the targets and reports the moving one (`observe-signature` / `observe-other-signature` findings), places frames on the engine timeline, and tolerates per-fixture period jitter in the group verdict; `beatLock` needs a beat-mode speed (`temporal.clock`); `observe.triggers` fires trigger actions at offsets inside a live window through the `modifiers.trigger` path (no undo step).
- **Tools** (`packages/agent-kit/src/tools/`, `createTools()`): `inspect`, `operations`, `describe`, `apply`, `observe` (`delegate` / `ask_user` return with A5), plus the opt-in `screenshot` (`createTools({ screenshot: true })`, enabled by the app bridge; see *Screenshot* below). Host-agnostic `ToolDefinition`s (JSON input schema from Zod, `run(host, input, { actor, signal })`) that return MCP-friendly `text` + `json` content. Domain failures (validation findings, failed expectations) come back as `isError` results. `describe` also serves guide topics (`guide:plugin-authoring`, `guide:modifier-design`, `guide:plugin-sdk`, `guide:<skill>/<file>`). Ergonomics (WP-J): every surface shows the apply envelope `{ label, ops: [ { op, input } ] }` (apply description with a full example, an `operations` footer, `describe` returns an input summary plus a ready-to-copy `exampleCall` built from the op's first example); `apply` folds input keys placed next to `op` into `input` (`envelope.ts`, see [operations](architecture/operations.md)); `parseInput` accepts key aliases (`describe`: `op`/`selector`/`operation`/`name` → `id`; `inspect`: `id`/`ids`/`query`/`target` → `selector`, top-level `{ op, input }`) and names unknown and expected keys on failure. `app/utils/agents/usability-eval.test.ts` (env-gated) dumps the tool surface of a seeded 22-fixture stage and replays recorded agent sessions for usability evals.
- **Screenshot** (ADR 0002 §5 opt-in tool; `app/utils/agents/screenshot/`): returns a PNG (MCP image content) plus a caption. `view: "layout"` (default) is a schematic top view built from the project model, so it works on any page and headless: `stage-model.ts` (footprints via `kindToWorld`, heads via `headSamples` like the layout packet, colors via fixture photometry on the latest engine frame, neutral grey without one) → `layout-scene.ts` / `viewport.ts` (pure, deterministic draw commands: world box with 0–1 ticks, room box, footprints, head dots, head 0 ringed + arrow to the last head, labels `name`/`id`/`none`, `highlight`, `region` fit/world/rect, `size` ≤ 2048) → `canvas-backend.ts` (OffscreenCanvas → PNG). `view: "canvas"` captures the 2D editor: `FixtureCanvas.vue` registers a capture (`editor-canvas.ts`) that asks the engine worker (`canvas.capture`) to draw and `convertToBlob` in one task, then composites it on the editor background; HTML overlays (modifier handles, guides) are not included, and without a mounted editor the tool answers with an error recommending `layout`. A 3D capture is not implemented (later: render the three.js viewport with `preserveDrawingBuffer` or an offscreen pass). Rotation semantics in text: `orientation` in `project.digest` / `fixtures.find` / `fixtures.get`, see [operations.md](architecture/operations.md#coordinates).
- **App host** (`app/utils/agents/host.ts`, `createAppAgentHost()`): `AgentHost` on the operations registry, `applyOperations` (actor per call, undo label `AI: <label>`), the read API, the event log and `observe` from `~/utils/observability` (loaded lazily; a clear "observe is not available" error if it cannot load). Guides are bundled lazily as `?raw` (`guides.ts`).
- **CLI** `packages/mcp-bridge` (`pixelmapper-mcp`, Bun; `bun run mcp`): a thin stdio MCP server. It serves the tool list the **app announces** (dynamic `tools/list` plus `notifications/tools/list_changed`) and forwards `tools/call`; tools execute in the app. Contract: [mcp-bridge-protocol.md](architecture/mcp-bridge-protocol.md); usage: [packages/mcp-bridge/README.md](packages/mcp-bridge/README.md).
  - **Transport:** the app (tab or Tauri webview — one transport for both until the in-process Rust server, plan A8.3) connects as a WebSocket client to `ws://127.0.0.1:7778`. Auth uses an Origin allow-list plus a pairing token from `~/.pixelmapper/mcp-token`. Only the latest app connection is active. The hub uses `node:http` + `ws` rather than `Bun.serve`, so the same code runs under Bun and under Vitest (Node).
  - **Several MCP clients:** the first CLI process is the **hub**; later ones connect to it as **relays**, and a relay takes over the port when the hub exits. Every call carries the MCP client name, so the app attributes it as actor `agent:mcp:<client>`.
  - **Offline behaviour:** with no app connected, `tools/list` returns the last-known list (`~/.pixelmapper/mcp-tools.json`) or built-in placeholders, plus the local `pixelmapper_status` tool. Calls fail with a pairing hint.
  - **Prompts:** `docs/ai/skills/**/prompts/*.md` (YAML frontmatter `name`, `description`, `arguments`; `{{arg}}` placeholders) are served as MCP prompts.
- **Bridge client** (`app/utils/agents/bridge-client.ts` + `bridge-calls.ts`, `bridge-status.ts`): Vue-free WebSocket client following the protocol doc (hello with token + app info + tools, `call` → tool run as actor `agent:mcp:<client>`, `cancel` aborts, ping/pong, backoff 1/2/5/10 s, no reconnect after 4001/4002/4003). `agent-bridge.ts` is the per-window singleton (settings in `localStorage` `pixelmapper.agentBridge`, lazy host/tools). It is exposed as `getAgentBridge()` through `#platform` (web and Tauri share it; ADR 0002 B8/B12) and started by `app/plugins/08.agent-bridge.client.ts` when enabled.
  - **Settings → MCP Server** (`SettingsDialog.vue` with tabs MCP Server / Shortcuts, mounted once in `app.vue`, opened by the header gear, ⌘, and the desktop menu; `ExternalAgentsSection.vue`): on/off per device, pairing-token field, connection status (connected / waiting for pixelmapper-mcp / token rejected / another window connected / update needed), copyable Claude Code / Claude Desktop snippets. Desktop: `#platform` `getMcpSetupInfo()` → Tauri command `mcp_setup_info` (`src-tauri/src/mcp.rs`) reads the token file and the CLI path of the checkout, so pairing is one click (**Use it**).
  - **Desktop menu bar:** *Pixelmapper → Settings…* (⌘,) and a top-level **MCP** menu (*MCP Server Setup…*, *Copy Claude Code Command*, *Copy Claude Desktop Config*); ids `app.settings`, `mcp.*` in `app-commands.ts`.
  - **Tauri:** `csp` is `null` in `tauri.conf.json`, so the webview may open `ws://127.0.0.1:7778` without a capability. If a CSP is introduced, add `connect-src ws://127.0.0.1:7778`.
- **Effect capabilities** (for agents and people alike, see [engine.md](architecture/engine.md) and [authoring content plugins](architecture/guides/authoring-content-plugins.md)): ABI 1.3 (`worldAspect`, `worldDepth`, `Sample.z`, room `u`/`v`), the `trigger` param type (hold / release / multi-click from live buttons), canvas hints (`ui: { canvas: 'point' | 'radius' }`, see Glossary) and SDK pattern helpers (`plugin-sdk/assembly/{patterns,patterns-time,trigger}.ts`).
- **Effect-authoring skill** ([SKILL.md](docs/ai/skills/effect-authoring/SKILL.md), plan M5): `docs/ai/skills/effect-authoring/` is the single source of the workflow an AI follows to build a spatial effect *with its controls* (`SKILL.md`, `patterns.md`, `ui-rules.md`, `verification.md`, `examples/` → the built-ins `plugins/corner-wave` and `plugins/mirror-runner`). Served three ways: Claude Code skill `pixelmapper-effects` (`.claude/skills/pixelmapper-effects` is a directory symlink to it), MCP prompts `create-effect` / `add-controls`, and `describe` topics `guide:effect-authoring/<file>`.
- **Acceptance:** [evals/effects/](evals/effects/README.md) holds one scenario per target effect (prompt, expected controls, `observe` expectations), run manually from Claude Code / Claude Desktop (the automated eval runner, plan A6, is deferred). `app/utils/agents/effects-acceptance.test.ts` runs the tool loop headlessly in Vitest; `app/utils/agents/mcp-e2e.test.ts` drives a real MCP client over stdio against the CLI and the app host.
- **Generated catalog:** `bun run docs:ai` writes the operation catalog (id, kind, namespace, one-line summary) into `docs/ai/index.json`.

## Direct DMX Control (Universe Inspector)

The Universe Panel (`UniversePanel.vue`) provides direct, low-level access to the DMX buffer.
- **Banner Grouping**: Fixtures appear as cohesive units with a single header.
- **Fader Components**: `DmxChannelFader.vue` enables per-channel manipulation with horizontal icon previews, capability selection (popover), and precise numeric entry.
- **Overrides**: All manual adjustments create high-priority overrides in `engineStore.overrideMap`, bypassing modifiers until cleared (drag sets, double-click clears, numeric input fine-tunes). The engine applies them on its final output (packet 0x19, ADR 0005 D1); the main thread never modifies frames.
- **High-Frequency Performance**: To ensure 60fps even with 512+ reactive DMX values, the Grid and Faders use a "Bypass Reactivity" pattern. Instead of Vue template interpolation (which triggers expensive virtual DOM patches), values are pushed directly to cached DOM nodes via `requestAnimationFrame` using the `bufferRevision` reactive trigger only for the initial scheduling.
- **Dual View Modes**:
    - **Grid View**: A visual, bit-packed representation of the universe helpful for identifying overlaps and gaps. Windowed above 64 universes (`FULL_RENDER_MAX_ROWS`; smaller grids keep every row mounted so the universe inspector's dropdown, which follows the rows the grid's IntersectionObserver reports during its smooth scroll, lands where it did before windowing): only the rows in/near the viewport (plus the row of a running drag) are in the DOM, the rest are spacers of exactly their height (`address-grid-window.ts`). A *jump* (a scroll position whose visible rows are not rendered: scrollbar dragged far, grid shown) mounts just the visible rows; the overscan follows `JUMP_SETTLE_MS` after that frame, one side per task (WebKit lays out ~100 µs per cell of absolutely positioned boxes). Strip width comes from a `ResizeObserver` (a strip mounted with its row is not in the document yet: width 0 is ignored), row height from the observer's border box (no forced layout); a grid mounted hidden (`v-show`) builds no cells until a width is known; cells are built per rendered universe from a fixtures-by-universe index (`address-grid-cells.ts`), live value labels are written only for visible rows. The 512 cells of a strip are no Vue vnodes (bypass reactivity): Vue renders the strip element empty, one post-flush effect of the grid hands each mounted strip its cells and the live state (selection, drag dimming, drag ghost), and `AddressGridStrip` (`address-grid-strip.ts`) clones cells from prototype nodes and patches only the cells whose data or state changed; pointerdown is delegated to the strip. Its markup equals the former per-cell template (`address-grid-strip.test.ts` compiles that template as the reference).
    - **Fader panel**: the channel map of the selected universe is built only from the fixtures touching it (index per scene change, `universe-channel-groups.ts`). The panel is windowed horizontally (`universe-panel-window.ts`): groups sit at computed x positions inside a content box of the full width (19,500 px for 512 faders), and only the faders inside the viewport plus 8 faders of overscan per side are mounted (about 50 instead of 512); a strip's group mounts just its visible slice behind a padding of the skipped faders. The window moves in steps of 8 faders, at most once per frame. A universe change reuses the panel and its mounted faders (keys are universe-local addresses, the scroll position returns to channel 1) instead of remounting 512 fader components per visible-universe change of the grid; `scrollToChannel` scrolls to the computed position, so the target need not be mounted.
    - **Table View (`PatchTable.vue`)**: A structured list optimized for auditing fixture settings (ID, Name, Type, Mode, Address, etc.). Windowed like the grid (also the public share page `pages/share/[token].vue`): only rows in/near the viewport are rendered, spacer rows replace the rest at the measured row pitch (`use-windowed-rows.ts`), and invisible zero-height "width rows" hold each column's widest texts so the auto-layout column widths equal those of the full table (`use-column-width-rows.ts`, candidates found by canvas estimates in `app/utils/table/`).
    - **Universe dropdown ↔ grid**: choosing a universe (dropdown, or selecting a fixture in another universe) scrolls the grid smoothly to its row (`scrollToUniverse`); while that scroll runs (until `scrollend`, 200 ms without a scroll event, or a wheel / touch / pointer / key input of the user) the grid does not report the rows it passes, so the dropdown stays on the chosen universe. When the user scrolls the grid, the dropdown follows the reported rows and the inspector does not scroll the grid back to them. (Before, a passed row replaced the chosen universe and re-targeted the scroll, so far jumps ended somewhere on the way.)
    - **Selection Sync**: Both views are fully synchronized with the `engineStore.selectedIds` and the 2D Workspace.
- **View switching:** the grid uses `v-show` (keeps scroll state), the table `v-if`.
- **Property panel channel rows** (`FixturePropertiesSectionRows.vue`): sections with more than 64 rows (a 170-head strip has 510) are windowed with `use-windowed-rows.ts` in the panel's scroll area: only rows in/near the view (plus the focused row) are mounted, spacers of the skipped rows' height minus the list gap keep every position and the scroll height (`channel-row-window.ts`); rows of differing heights fall back to rendering all. The colour control collects each fixture's RGB channels once per (type, name) pair (`color-fixtures.ts`), not per head entry.
- **High-resolution DMX (16/24-bit):** fine channels are synthesized as independent `GENERIC` channels during parsing and shown as separate faders. The Rust engine renders the coarse channel in a float `render_buffer` and packs the high-precision value into the byte slots.
- **Patching & boundaries:** fixtures never cross the 512-channel universe boundary, except fixture kinds that declare `spansUniverses` (long LED strips; `app/utils/engine/addressing.ts`). Drag-and-drop in `AddressGrid` enforces this with a live address label and conflict highlighting.
