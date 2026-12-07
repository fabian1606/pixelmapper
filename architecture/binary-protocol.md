# Binary Protocol

## Overview

All configuration from the engine-store to the render engine uses one compact binary format. The TypeScript encoder (`app/utils/connectors/binary-encoder.ts`) is the single source of truth; the parsers live in `rs-engine/core/src/bin_protocol.rs` and serve both engine hosts (ADR 0005 D4): the WASM engine in the web worker and the native engine in the desktop app (`engine_dispatch`, the payload as raw IPC body). Output to devices (Art-Net frame sets, ESP serial/WebSocket frames) uses other formats, see [engine.md](engine.md#output-sinks-adr-0005-d2-d5) and `extensions/connector-esp/protocol.ts`.

> **Plugin-system change (plan P3):** `TYPE_FX_BIN` was replaced by `TYPE_MODIFIERS_BIN` (same id 0x16) and the layout packet moved to v2. The ESP32 firmware still parses the old formats, so on-device rendering is broken until plan P6.2 (the ESP becomes a pure output device per ADR 0001); DMX output streamed from the browser is unaffected.

## Frame Format

The builders (`buildLayoutBin`, `buildLayoutDeltaBin`, `buildChannelsBin`, `buildModifiersBin`, `buildEffectsBin`) return an *engine frame* with a 5-byte header (since ABI 11; the current ABI is 12):

```
[type: u8][len: u32 LE][payload × len]
```

- `type` — packet type constant
- `len` — payload length (any size; there is no 64 KB limit)
- `payload` — type-specific binary data

Engine packets travel as whole messages (worker `postMessage`, Tauri raw IPC body), never through a byte stream, so they carry no sync magic. Callers strip the header with `packet.subarray(ENGINE_FRAME_HEADER)` (= 5) and hand the payload plus the type to the engine: the worker calls `dispatch_bin`, the native host's `engine_dispatch` takes the type in a header. The `BufWriter` writes into a growable `ArrayBuffer` (doubling, presized by the layout and channels builders); a packet is a view of that buffer, or a trimmed copy when more than 1 MiB and a quarter of it would stay unused.

The ESP serial/WebSocket protocol (`extensions/connector-esp/protocol.ts`, `[0xAA][0x55][type][len u16]`) is separate and keeps its framing and 64 KB limit. (The firmware's on-device `engine_dispatch` in `pio/`, `pio-ws/` still expects the pre-plugin formats; on-device rendering is broken anyway, see the note above.)

**Sizes that scale with the project are u32 (ABI 11):** DMX indices, fine-byte indices, fixture counts and indices, channel counts, head indices, rank counts, rank entries and their fixture / head / rank, mask byte counts, and the instance / effect counts. Counts the user authors per element (segments, textures, params, types, plugin index, row, repeat) stay u16 / u8. The Rust parsers check every u32 count against the bytes left (a corrupt count fails instead of allocating) and reject rank-table indices ≥ 2^24 (`MAX_RANK_INDEX`).

## Packet Types

| Constant | Value | Description |
|----------|-------|-------------|
| `TYPE_BPM` | `0x10` | Global BPM (f32 LE) — firmware only; the app sets the tempo with the host's `setBpm` |
| `TYPE_TIMESYNC` | `0x13` | Clock alignment (f32 LE, elapsed ms) — firmware only, no longer sent by the app |
| `TYPE_LAYOUT_BIN` | `0x14` | Fixtures, channels, heads (v4 since ABI 11) |
| `TYPE_CHAN_BIN` | `0x15` | Chaser configurations per DMX channel (v4 since ABI 13) |
| `TYPE_MODIFIERS_BIN` | `0x16` | Modifier instances (content plugins; v4 since ABI 11) |
| `TYPE_EFFECTS_BIN` | `0x17` | Effect motion + texture layers (effect editor; v9 since ABI 14) |
| `TYPE_INTENSITY_BIN` | `0x18` | Intensity map: every intensity slot with its dimmer class (ABI 12; a factor list ABI 4–11) |
| `TYPE_OVERRIDES_BIN` | `0x19` | Fader overrides on the final output (ABI 10, ADR 0005 D1) |
| `TYPE_HIGHLIGHT_BIN` | `0x1A` | Highlight blink slots on the final output (ABI 10, ADR 0005 D1) |
| `TYPE_CHAN_DELTA` | `0x1B` | Chaser configs of some channels, 0x15 format (delta, ABI 12) |
| `TYPE_LAYOUT_DELTA` | `0x1C` | New positions of existing fixtures (delta, ABI 12) |
| `TYPE_INTENSITY_FACTORS` | `0x1D` | One intensity factor per class of the 0x18 map (ABI 12) |

Removed: `TYPE_FX_BIN` (0x16, legacy effects). The worker additionally receives plugin modules (`plugin-load`) and, next to each modifiers packet, the plugin table (index → content hash); these are worker messages, not framed packets.

## Send Policy

Packets are sent **only on change**, tracked via revision counters (and input identities for 0x18–0x1A) in `engine-store.ts`. Since ADR 0005 P1 a change is dispatched in a microtask of the same task (coalesced, one dispatch per packet type per task), not on the next animation frame (see [engine.md](engine.md#engine-storets--packets-and-dispatch)):

- On engine start (and on a worker respawn / native engine rebuild): all packets, replayed by the host
- Afterwards: only the packet whose inputs changed — or, for edits that touch part of the layout or the chasers, a *delta* (0x1B, 0x1C) that costs in proportion to the change instead of the whole project (32 MB of layout at 1M channels)

In steady state nothing is sent.

**Full packets and deltas (ABI 12).** Every packet type except 0x1B / 0x1C replaces the whole state of its kind. A delta changes part of the state of its *base* type (0x1B → 0x15, 0x1C → 0x14). Consequences for everything between the store and the engine:

- *Replay cache* (`PacketReplay`, `app/utils/engine/packet-replay.ts`, used by `WorkerEngineHost`; the native `EngineCore`, `src-tauri/src/engine/core.rs`, has the same rule): full packets are kept per type in first-dispatch order; deltas are appended to an ordered log; a full packet of a base type drops that base's logged deltas; `reset` clears both. Replay = full packets in first-dispatch order, then the delta log in arrival order. This is correct because chaser configs are carried per DMX slot across layout syncs (a newer full layout replayed before older channel deltas gives the same state), and the store sends channel deltas for every fixture whose DMX assignment changes with a full layout.
- *Coalescing:* a state command directly followed by one of the same kind is skipped (Tauri `CommandLane`, native runner `superseded_by`). Deltas are exempt (`isDeltaPacket` / `delta_base`); 0x18 and 0x1D are full replacements and still coalesce.
- The delta log grows until the next full packet of its base. The engine store sends a full packet instead of a delta once the deltas since the last full packet would outgrow it (layout), or outgrow max(last full channels packet, 64 KiB) (channels), so the log stays below about twice the full state.
- *Sender rules* (`EngineSync`, state.md): a full layout (0x14) is sent with a channels delta for every fixture whose channels or DMX changed or that is new; a patch conflict (a DMX slot used by two channels) anywhere in the project makes every channel change a full 0x15, because which config wins a shared slot depends on the order of the whole packet.

## Payload Formats

### TYPE_BPM (0x10)
```
[bpm: f32 LE]
```
Total: 4 bytes payload.

### TYPE_TIMESYNC (0x13)
```
[elapsed_ms: f32 LE]
```
Firmware only (not sent by the app). Used for clock alignment via exponential smoothing: `offset = offset * 0.85 + newOffset * 0.15`.

### TYPE_LAYOUT_BIN (0x14, v4)
```
[meters_per_unit: f32 LE]   // v3: meters per normalized world unit (STAGE_SIZE_METERS)
[fixture_count: u32 LE]     // 0 is valid (empty project): 8-byte payload
for each fixture:
  [group_index: u32 LE]     // position in the flat fixture list
  [id_hash: u32 LE]         // FNV-1a of the fixture id (stable seeds)
  [channel_count: u32 LE]
  for each channel:
    [dmx_index: u32 LE]     // 0-based absolute DMX address
    [channel_type_id: u8]   // see channel type table below
    [world_x: f32 LE]       // normalized 0–1 world position
    [world_y: f32 LE]
    [world_z: f32 LE]       // v3: height above the floor, same unit as x/y (fixture.positionZ)
    [resolution: u8]        // 0 = fine byte of another channel, 1 = 8 bit, 2 = 16 bit
    [fine0: u32 LE]         // dmx index of the fine byte (0xFFFFFFFF = none → NO_FINE_BYTE = usize::MAX in the engine)
    [fine1: u32 LE]         // reserved (24 bit), 0xFFFFFFFF
    [range_min: u8]         // output remap range
    [range_max: u8]
    [head_index: u32 LE]    // beam index within the fixture (rgb / panTilt heads), any u32
```

`world_x/world_y` are computed in `buildLayoutBin` with the beam rotation transform (strips: the LED group's center on the sampled curve), one rotation matrix per fixture (`layout-geometry.ts`, bit-identical to `beamWorld3`). The engine groups channels with equal `(group_index, head_index)` into heads and detects their color system (RGB, RGBW, RGBA, CMY) and pan/tilt pairs.

Per fixture 12 bytes, per channel 32 bytes. Example: 20 fixtures × 4 channels = `5 + 8 + 20×12 + 80×32` = **2,813 bytes**; 1M channels ≈ 32 MB.

v3 (ABI 1.3) added `meters_per_unit` and `world_z`. The engine derives the *room* (bounding box of all channel x/y) from the layout and passes it to plugins as `Frame.worldAspect`/`worldDepth`/`metersPerUnit` and per-sample `Sample.z`/`u`/`v` (see `architecture/adr/0001-*.md`, ABI 1.3).

### TYPE_CHAN_BIN (0x15, v4)
```
[entry_count: u32 LE]
for each entry:
  [dmx_index_count: u32 LE]
  [dmx_index: u32 LE] × dmx_index_count
  [chaser_config: ChaserConfig]
```

**ChaserConfig encoding:**
```
[steps_count: u8]
[active_edit_step: u8]
[is_playing: u8]           // 0 or 1
[step_duration: SpeedConfig]
[fade_duration: SpeedConfig]
[step_values: f32 LE] × steps_count
[playback: u8]             // v2: 0 loop, 1 pingpong, 2 once-hold
[cycle: f32 LE]            // v2: fixed common restart, step_duration's unit (0 = none; the app sends 0, see below)
[length_count: u8]         // v2: own step lengths (0 = all steps last step_duration)
[step_length: f32 LE] × length_count   // step_duration's unit; missing entries = step_duration
[section: f32 LE]          // v4: own steps section (host's f64 sum of the step lengths; 0 = static)
```

v2 (ABI 2, effect-editor plan §3.1) appends playback, cycle and the lengths; v3 (ABI 11) widens the counts and indices to u32; v4 (ABI 13) appends `section`. Effect cycles are not written into the chasers any more: the effects packet (0x17 v8, today v9) carries one cycle pair per effect and the engine derives every member channel's effective cycle (`rs-engine/core/src/chaser_cycles.rs`): `max(effect cycle of the step unit over all effects of the channel, section)`, 0 = the config's own `cycle`. `section` is sent so that this max equals the host's former f64 computation bit for bit. Adding an effect to a million channels therefore costs one small 0x17 instead of rewriting and re-sending every member's chaser. There is no version byte, the ABI handshake guarantees both sides agree. The steps section is the sum of the step lengths; timing in [engine.md](engine.md#effect-timing-abi-2).

**SpeedConfig encoding:**
```
[mode: u8]                 // 0=Time, 1=Beat (2 = former Infinite: parsed as beat length 0 = static)
[time_ms: f32 LE]
[beat_value: f32 LE]
[beat_offset: f32 LE]
```

Channels with identical `chaserConfig` objects (all encoded fields, v2 fields included) are grouped into a single entry by `buildChannelsBin` (`ChaserGrouper`, `chaser-groups.ts`: the same object joins its group directly, other configs are bucketed by a numeric hash and compared field by field; entries and their indices keep first-seen order). This is critical for packet size: if all 80 channels have the same value (common case), the packet contains just **1 entry** regardless of fixture count.

### TYPE_INTENSITY_BIN (0x18, intensity map, ABI 12)

```
[class_count: u32 LE]
[count: u32 LE]
for each intensity slot:      // fixture order, then slot order (`intensitySlots`)
  [dmx_index: u32 LE]         // 0-based absolute buffer index
  [class_index: u32 LE]       // < class_count, else the packet is rejected
```

Sent when the patch or the group membership changes. A *class* is the list of group dimmers covering a fixture (class 0 = no group); every slot of every fixture is listed (DIMMER channels, or the COLOR channels of fixtures without one). Built by `buildIntensityMap(fixtures, groups)` (`utils/engine/intensity.ts`), which also returns the group keys per class. Truncated payloads and trailing bytes are rejected (-1).

### TYPE_INTENSITY_FACTORS (0x1D, ABI 12)

```
[count: u32 LE]
[factor: f32 LE] × count      // one per class of the map
```

Sent on every master / group fader tick (no work per channel). `encodeIntensityFactors(classes, master, groupLevels)`: factor = `Math.max(0, master) × product`, the product starting at 1 and multiplying `Math.max(0, level)` of every group in `groupLevels` iteration order that covers the class and is below 1 (once per listing) — the same double arithmetic as the former per-fixture factor, then f32. The engine (`intensity.rs`) expands map + factors into its `(slot, factor)` list whenever either arrives: map order, entries with a factor ≥ 1.0 skipped (NaN kept), clamped to 0..1; a class without factor (index ≥ count) stays at full, surplus factors are unused. It multiplies the working values after the modifiers, before the range remap, so the DMX output and the 2D canvas preview both show it. Truncated payloads and trailing bytes are rejected (-1). The output is bit-identical to the former explicit factor list.

### TYPE_CHAN_DELTA (0x1B, ABI 12)

Payload byte-identical in format to 0x15 (`buildChannelsBin(fixtures, TYPE_CHAN_DELTA)` for the changed fixtures). The engine parses it like 0x15 — which only assigns the listed DMX indices and clears nothing; the type only tells hosts it is a delta.

### TYPE_LAYOUT_DELTA (0x1C, ABI 12)

```
[count: u32 LE]
for each fixture:
  [group_index: u32 LE]       // a fixture of the last 0x14
  [channel_count: u32 LE]     // must equal its channel count in the last 0x14
  [x: f32 LE][y: f32 LE][z: f32 LE] × channel_count   // bit-identical to what 0x14 writes for that channel
```

Moves existing fixtures; DMX, channel types, heads and everything else stay. `buildLayoutDeltaBin(fixtures, groupIndices)` writes the coordinates through the same per-fixture routine as `buildLayoutBin` (`ChannelPositions`, `layout-geometry.ts`). The engine parses the whole payload and validates every record (known group index that occurs once in the layout, matching channel count) before changing anything; a mismatch, truncated payload or trailing bytes → -1 with no state change. It then writes the targets' positions and updates what depends on them (heads, room, the `LayoutIndex` cluster split — checked inside each moved fixture, re-derived only when it changed — view projections, and `layout_rev`, which rebuilds effect plans and modifier sample caches on the next frame). Chaser slots and the DMX mapping are untouched. Every later frame equals the one of an engine that got the full layout with the new positions (`rs-engine/core/tests/layout_delta.rs`).

### TYPE_OVERRIDES_BIN (0x19)

```
[count: u32 LE]
for each override:
  [dmx_index: u32 LE]      // 0-based absolute buffer index
  [value: u8]              // raw DMX value (the encoder rounds + clamps to 0–255)
```

Replaces the whole list; count 0 = no overrides. Built by `encodeOverrides(overrideMap)` (`utils/engine/overrides.ts`). The engine writes each value onto `dmx_buffer` after the range remap (patched or not; indexes beyond the buffer are ignored), so the DMX output and the canvas show it. Truncated payloads and trailing bytes are rejected (-1). 5 bytes per entry.

### TYPE_HIGHLIGHT_BIN (0x1A)

```
[half_period_ms: f32 LE]   // blink half period (encoder: HIGHLIGHT_HALF_PERIOD_MS = 250; ≤ 0 / NaN → 250)
[count: u32 LE]
for each slot:
  [dmx_index: u32 LE]      // 0-based absolute buffer index
  [on: u8]                 // value in the lit half (white / open)
  [off: u8]                // value in the dark half (0; shutter and color wheel keep their open value)
```

Replaces the whole list; count 0 = no highlight. Built by `encodeHighlight(buildHighlightSlots(fixtures))` (`utils/engine/highlight-overlay.ts`). Applied after the overrides (on top of everything): `on` while `floor(wall_ms / half_period_ms) % 2 == 0`, with `wall_ms` the worker's `Date.now()` passed by `WasmEngine.set_wall_clock` before each render. Truncated payloads and trailing bytes are rejected (-1). 8 + 6 bytes per slot.

### TYPE_MODIFIERS_BIN (0x16)
```
[version: u8]              // 4 (only this version is parsed)
[count: u32 LE]
for each instance:
  [key: u32 LE]            // FNV-1a of the instance id (runtime instance id, seeds)
  [view: u8]               // v3: view face (0 top, 1 bottom, 2 front, 3 back, 4 left, 5 right; unknown = top)
  [plugin_index: u16 LE]   // index into the plugin table sent with the packet
  [signature: u8]          // 0 = scalar, 1 = rgb, 2 = panTilt
  [output: u8]             // 0 = bipolar, 1 = absolute, 2 = scale (from the manifest)
  [blend: u8]              // 0 add, 1 override, 2 multiply, 3 max, 4 min
  [strength: f32 LE]       // 0–1
  [speed: SpeedConfig]
  [scope: u8]              // 0 across, 1 within
  [mode: u8]               // 0 none, 1 linear, 2 radial, 3 conical, 4 order
  [origin_x, origin_y, end_x, end_y: f32 LE]
  [reverse: u8]
  [grouping_kind: u8]      // 0 none, 1 everyN, 2 sections, 3 random
  [grouping_n: u8]
  [grouping_seed: u32 LE]
  [within_offset: u8]      // 0 none, 1 order
  [rank_entries: u32 LE]   // only for mode order / within_offset order
  ([fixture_index: u32 LE][rank: u32 LE]) × rank_entries
  [type_count: u8]
  [channel_type_id: u8] × type_count     // scalar targets (empty = all; rgb/panTilt: none)
  [mask_bytes: u32 LE]                   // 0 = all fixtures
  [mask: u8] × mask_bytes                // bit i → fixture with group_index i
  [param_count: u16 LE]
  [param: f32 LE] × param_count          // manifest params, encoded in schema order
```

Instances whose plugin manifest is unknown to the client are skipped until the plugin resolves. Ranks are resolved in TS (`resolveDistribution`, on the fixture origins projected onto the instance's view face) and sent for targeted fixtures only; the engine store reuses them across packets while the layout and patch revisions stay (`ModifiersPacketMemo`: a strength slider does not re-rank). The handle (`origin`/`end`) is in the canvas coordinates of the instance's face (see *View faces* below). Params are encoded by `encodeParams(schema, values, { ticks: rankCount })` (`@pixelmapper/plugin-toolchain/params`): number/int/bool/enum(index)/angle 1 slot, point 2, color 3, curve 128 (LUT over its domain), gradient 33, steps 18. Fixed size per instance: 71 bytes + 8 × rank entries + types + mask + 4 × params. v4 (ABI 11) widened the count, rank entries and mask length to u32; there is no size limit.

### TYPE_EFFECTS_BIN (0x17)

Motion and texture of the effect editor (plan §3.2); steps stay in 0x15 (step gradients are baked into the step values by the host, `app/utils/effects/gradient-bake.ts`). Built by `buildEffectsBin(effects, fixtures, groups)` (`groups` = `sidebarPatternGroups(sceneNodes)` for the pattern `group` unit and the "fixtures in each group" repeat).

Version 2 (ABI 3, Phase 5) added the segment `width` and `rank_count` and the texture `area`. Version 3 (ABI 6, pattern units, plan §4.7) adds a `head` to every rank entry, so a pattern can number single heads. Version 4 (ABI 7, view faces plan Phase 5) added one `view` byte per effect. Version 5 (ABI 8, per-element view faces) moves it to every motion segment and texture (the effect has none). Version 6 (ABI 9, element blend modes) adds a `blend` byte and the timeline `row` to every motion segment and texture. Version 7 (ABI 11) widens the effect count, mask length, rank count and rank entries to u32 (`ALL_HEADS` = 0xFFFFFFFF). Version 8 was developed twice in parallel: the chaser cycles after the timings (ABI 13, `buildEffectsBin(…, chaserCyclesOf)`: the committed effect's `effectCycle` per unit; a drag preview restarts the steps with the committed version) and, on the effect-editor line, the motion features (kind 4 = pulse and a tail after every segment's rank list: pass, rotate arms / twist, expand origins (handles or random) and the easing curve LUT, `app/utils/connectors/effects-motion-wire.ts`, `rs-engine/core/src/motion_front.rs`; ABI 11 there) plus the texture features (noise param slot 6 `drift` and a tail after every texture's params: unit, sparkle mode, wave shape / offset, the arrow and the resolved unit table, `app/utils/connectors/effects-texture-wire.ts`, `app/utils/effects/texture-units.ts`, `rs-engine/core/src/texture_units.rs` / `texture_wave.rs`; ABI 12 there). Version 9 (ABI 14) merges both lines and widens the texture unit table to u32 counts and indices (head 0xFFFFFFFF = every head); the engine accepts only version 9.

```
[version: u8]              // 9
[count: u32 LE]
for each effect:
  [key: u32 LE]            // FNV-1a of the effect id (texture seeds)
  [type_count: u8]
  [channel_type_id: u8] × type_count     // the category's channel types (CHANNEL_CATEGORIES)
  [mask_bytes: u32 LE]                   // always sent by the encoder (0 = all fixtures)
  [mask: u8] × mask_bytes                // bit i → fixture with group_index i
  [motion timing]                        // timing = SpeedConfig, [playback: u8], [cycle: f32 LE]
  [texture timing]                       //   cycle: common restart in the layer's unit (0 = none)
  [has_chaser_cycle: u8]                 // v8: 0 = leave the chasers' cycles alone (golden scenarios)
  [chaser_cycle_beats: f32 LE]           // v8: common restart of the steps on the effect's channels (beat steps)
  [chaser_cycle_ms: f32 LE]              // v8: … (time steps); members = mask × channel types
  [segment_count: u16 LE]
  for each segment:
    [start: f32][end: f32]               // window on the motion progress (0–1)
    [view: u8]                           // v5: segment's view face (0 top, 1 bottom, 2 front, 3 back, 4 left, 5 right; unknown = top)
    [blend: u8]                          // v6: 0 add, 1 multiply (mask), 2 subtract (cut out), 3 max, 4 min, 5 override; unknown = add
    [row: u16 LE]                        // v6: timeline row (0 = top); the engine composites bottom → top
    [kind: u8]                           // 0 travel, 1 expand, 2 rotate, 3 pattern, 4 pulse (v7)
    [front: u8]                          // 0 band, 1 ring, 2 spot (encoder: spot ⇔ width set on travel/rotate)
    [origin_x, origin_y, target_x, target_y: f32]   // canvas coordinates of the segment's view face; no target → origin
    [radius: f32]                        // expand; rotate spot: orbit radius (0 → |target − origin|, else 0.25)
    [width: f32]                         // v2: spot width (world units), 0 = no spot
    [attack, hold, release, gap: f32]    // envelope weights (normalized by the engine)
    [repeat: u16]                        // ≥ 1
    [easing: u8]                         // 0 linear, 1 ease-in, 2 ease-out, 3 ease-in-out
    [strength: f32]                      // 0–1
    [pattern_order: u8][pattern_fold: u8]    // 0 drawn, 1 patch; fold n = every n-th, 0 = pairs / halves / random (informational)
    [rank_count: u32 LE]                 // v2: distinct folded ranks (s = rank / rank_count)
    [rank_entries: u32 LE]               // pattern only: ranks resolved + folded in TS (effects/pattern.ts)
    ([fixture_index: u32 LE][head: u32 LE][rank: u32 LE]) × rank_entries
                                         // v3: head = beam index (layout head index), 0xFFFFFFFF = every head
                                         //   of the fixture; a head rank wins over its fixture's rank;
                                         //   samples without a rank stay dark
    [pass: u8]                           // v7: 0 through, 1 fill, 2 clear (travel / expand / rotate; others 0)
    [arms: u8]                           // v7: rotate beams 1–8 (others 1)
    [twist: f32]                         // v7: rotate, turns per world unit of distance from the origin (others 0)
    [origin_mode: u8]                    // v7: expand 0 handles, 1 random
    [sequence: u8]                       // v7: expand handles 0 together, 1 one after another
    [origin_count: u8]                   // v7: random origins at once, 1–5
    [origin_seed: u32 LE]                // v7: random seed
    [bounds_x0, bounds_y0, bounds_x1, bounds_y1: f32] // v7: the effect's heads in the segment's face (random; else 0, 0, 1, 1)
    [origin_count2: u16 LE]              // v7: further expand origins (handles mode only)
    ([x: f32][y: f32]) × origin_count2
    [curve_len: u16 LE]                  // v7: easing curve LUT entries (0 = the easing enum; encoder sends 128)
    [curve: u16 LE] × curve_len          //   front position × 65535 at i / (curve_len − 1), linear between entries
  [texture_count: u16 LE]
  for each texture:
    [start: f32][end: f32]               // window on the texture progress (0–1)
    [view: u8]                           // v5: texture's view face (area and noise positions in it; unknown = top)
    [blend: u8]                          // v6: as for segments (encoder sends multiply, max, min or override)
    [row: u16 LE]                        // v6: timeline row (0 = top)
    [kind: u8]                           // 0 noise, 1 sparkle, 2 strobe
    [anchor: u8]                         // 0 progress, 1 front (× summed motion mask), 2 space (× area weight)
    [area_x, area_y, area_w, area_h: f32] // v2: center + full size of the space anchor, texture's face (zeros otherwise)
    [strength: f32 LE] × 32              // strength curve sampled at i / 31 (empty curve = 1)
    [param: f32 LE] × 8                  // noise: frequency, variation, coherence, sync, hardness, rate (steps per beat, default 8), drift (v8, 0–1), 0
                                         // sparkle: density (0–1 per 1/8-beat slot), decay (0–1 → 0.05–2 beats), 0…
                                         // strobe: rate (period in beats, or Hz in a time-mode texture layer; 0 = 1/4 beat / 10 Hz), flash (on fraction), scatter (0–1), 0…
    [unit: u8]                           // v8: 0 pixel, 1 fixture, 2 group, 3 all, 4 cells (informational; the table carries the units)
    [sparkle_mode: u8]                   // v8: 0 flash, 1 dropout (other kinds 0)
    [wave_shape: u8]                     // v8: strobe 0 hard, 1 soft, 2 pump (other kinds 0)
    [wave_offset: u8]                    // v8: strobe 0 none, 1 random, 2 alternate, 3 direction (other kinds 0)
    [has_arrow: u8]                      // v8: 1 = arrow below is set
    [from_x, from_y, to_x, to_y: f32]    // v8: noise drift / wave direction arrow, texture's face (zeros without)
    [unit_count: u32 LE]                 // v8 (u32 since v9): resolved units (0 = every head on its own)
    for each unit:
      [id: u32 LE]                       //   stable seed of the unit
      [x, y: f32]                        //   representative position (fixture / group / rig / cell center), texture's face
      [phase: f32]                       //   alternate phase 0–1
    [entry_count: u32 LE]                // u32 since v9
    for each entry:
      [fixture_index: u32 LE]            //   layout index
      [head: u32 LE]                     //   beam index, 0xFFFFFFFF = every head of the fixture
      [unit: u32 LE]                     //   index into the units (≥ unit_count: ignored)
```

Sizes: 58 bytes per effect + types + mask, 104 per segment (+ 12 per rank, + 8 per further expand origin, + 256 with a drawn easing curve), 219 per texture (+ 16 per unit, + 12 per unit entry).

**Texture features (v8 effect-editor line, kept in v9):** defaults (unit pixel without a table, flash, hard, offset random with `scatter` — the encoder sends None when scatter is 0 —, no arrow, drift 0) reproduce v7 bit for bit. *Units*: a head with an entry (a head entry wins over a whole-fixture entry) uses the unit's seed (`unit_seed(id, texture key)`), position and phase; a head without one keeps its own per-head seed and position. Anchor weights (area, front) stay per head. The host sends a table for every unit but pixel, and for a pixel wave with the Alternate offset (per head, phase = (fixture index + head index) parity). *Noise arrow*: patch scale `1 / len` instead of `lerp(8, 2.5, coherence)` and patches sampled at `p − dir × drift × len × 2 × beat` (drift 1 = two patch lengths per beat); the host sends the default arrow (rig center, +x, length `1 / lerp(8, 2.5, coherence)`) when only `drift` is set. *Sparkle dropout*: n = 1 − flash level. *Wave*: `x = p + offset`, offset none 0, random `scatter × hash01(seed, 3)`, alternate = unit phase, direction `−(sample − from)·dir / len`; `f = frac(x)`, hard `f < flash`, soft `0.5 + 0.5 cos 2πf`, pump `(1 − f)^2.2`.

**Motion features (v7 effect-editor line, kept in v9):** defaults (through, 1 arm, twist 0, handles, no origins, no curve) reproduce v6. *Pulse*: s = 0 for every sample, `level = envelope(frac(local × repeat))` on the raw (uneased) progress. *Pass*: with fill / clear the level is `fill = 1 − smoothstep(f − w, f, s)`, `f = q × (1 + w)`, `w` = the envelope's attack share, s clamped to 0–1 (0 at q = 0, 1 at q = 1; clear = 1 − fill); hold / release / gap / repeat do not apply and a rotate makes one non-cyclic turn. *Easing curve*: `q = lut(local)` instead of the easing enum (any kind except pulse; not monotonic). *Arms / twist* (rotate, through): `s += twist × distance`, `phase = (q × repeat − s) × arms`. *Expand origins*: the level is the max over all origins of the per-origin level (s = distance / radius); one after another gives origin j the slot `j/(n+1) … (j+2)/(n+1)` of the progress; random draws `origin_count` origins per pass at `bounds` (hash of seed, pass, origin), offset by j / count and faded out over their pass; clear = 1 − the combined fill.

**Element blend (v6):** the parser sorts segments and textures by `row`, highest first (stable; texture seeds keep the wire index), and composites them bottom → top (`rs-engine/core/src/blend.rs`). Motion starts at 0 and blends each active content segment's value `v` (strength × envelope × spot falloff; 0 where a pattern has no rank), then multiplies by every multiply (Intersect) segment's `v` and every subtract segment's `1 − v` whatever their row; textures start at 1 and blend each gain `1 − k × (1 − n)` (textures with `k` 0 at a sample are skipped), and the mask is scaled by the texture result. Inactive elements are transparent. The defaults (motion `add`, texture `multiply`) reproduce v5. The engine rejects other versions, truncated payloads and trailing bytes (-1).

### View faces (0x16 v3+, 0x17 v5+)

Every modifier instance and every effect *element* (motion segment, texture, step gradient) computes in 2D on the projection of the heads onto its *view face* (view faces plan, Phase 5; table in `app/utils/views/view-faces.ts`, mirrored by `rs-engine/core/src/view.rs`, shared vectors `view_vectors.json`). The host stores the face on the instance (`ModifierInstance.view`) and on each element (`MotionSegment.view`, `Texture.view`, `StepGradient.view`; missing = top, a new element takes the current canvas face) and sends its id: 0x16 one byte per instance, 0x17 v5 one byte per segment and per texture (gradients are baked into the step values on the host, in the gradient's face). One effect can mix faces: segments in different rows still add up into one mask (e.g. a `pattern` in top selecting towers plus a `travel` in front sweeping floor → top). Origins, targets, handles, areas and pattern ranks are in the element's face canvas coordinates (u right, v down; side faces have v = −height); pattern ranks are computed per segment on the heads projected onto the segment's face. `top` is the identity, so top-view projects encode the same coordinates as before. The layout packet is unchanged: it carries the true 3D head positions and the engine projects them.

## Channel Type IDs

```
RED=0  GREEN=1  BLUE=2  WHITE=3  WARM_WHITE=4  COOL_WHITE=5
AMBER=6  UV=7  CYAN=8  MAGENTA=9  YELLOW=10  LIME=11
INDIGO=12  DIMMER=13  PAN=14  TILT=15  PANTILT_SPEED=16
STROBE=17  STROBE_SPEED=18  STROBE_DURATION=19  ZOOM=20
FOCUS=21  IRIS=22  FROST=23  BEAM_ANGLE=24  BEAM_POSITION=25
PRISM=26  PRISM_ROTATION=27  BLADE=28  COLOR_WHEEL=29
COLOR_PRESET=30  COLOR_TEMPERATURE=31  GOBO_WHEEL=32
GOBO_SPIN=33  EFFECT=34  EFFECT_SPEED=35  EFFECT_DURATION=36
SOUND_SENSITIVITY=37  ROTATION=38  SPEED=39  TIME=40
FOG=41  MAINTENANCE=42  GENERIC=43  CUSTOM=44
```

These IDs are defined in both `CHANNEL_TYPE_ID` (TypeScript, `binary-encoder.ts`) and `channel_type_name()` (Rust, `engine.rs`). They must stay in sync; the per-channel-type seed (`Sample.channelSeed`) is the FNV-1a of the name.

## Bandwidth Analysis

At 921,600 baud = **115,200 bytes/sec**:

| Scenario | Packet sizes | Initial sync |
|----------|-------------|--------------|
| 20 fixtures, 4ch, 1 step, 5 modifiers | layout ~1,767B + channels ~230B + modifiers ~400B | ~20 ms |
| 40 fixtures, 4ch, 8 steps (grouped) | layout ~3,527B + channels ~300B + modifiers ~800B | ~39 ms |
| 40 fixtures, 4ch, 8 steps (all unique) | layout ~3,527B + channels ~9,600B + modifiers ~800B | ~120 ms |

After the initial sync, only changed packets are sent. Moving a fixture → a `TYPE_LAYOUT_DELTA` of that fixture (ABI 12). Changing a modifier → only `TYPE_MODIFIERS_BIN` resent. Changing an effect's motion or texture → only `TYPE_EFFECTS_BIN` resent.
