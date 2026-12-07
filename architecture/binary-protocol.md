# Binary Protocol

## Overview

All configuration from the engine-store to the render engine uses one compact binary format. The TypeScript encoder (`app/utils/connectors/binary-encoder.ts`) is the single source of truth; the parsers live in `rs-engine/core/src/bin_protocol.rs` and serve both engine hosts (ADR 0005 D4): the WASM engine in the web worker and the native engine in the desktop app (`engine_dispatch`, the payload as raw IPC body). Output to devices (Art-Net frame sets, ESP serial/WebSocket frames) uses other formats, see [engine.md](engine.md#output-sinks-adr-0005-d2-d5) and `extensions/connector-esp/protocol.ts`.

> **Plugin-system change (plan P3):** `TYPE_FX_BIN` was replaced by `TYPE_MODIFIERS_BIN` (same id 0x16) and the layout packet moved to v2. The ESP32 firmware still parses the old formats, so on-device rendering is broken until plan P6.2 (the ESP becomes a pure output device per ADR 0001); DMX output streamed from the browser is unaffected.

## Frame Format

Every packet is wrapped in a 5-byte header:

```
[0xAA][0x55][type: u8][len_lo: u8][len_hi: u8][payload × len]
```

- `0xAA 0x55` — magic bytes for synchronization
- `type` — packet type constant
- `len` — payload length as little-endian u16
- `payload` — type-specific binary data

The ESP32 firmware strips the header via a state-machine parser (`processByte` in `main.cpp`). The engine hosts get the payload without the header: the worker calls `dispatch_bin`, the native host's `engine_dispatch` takes the packet type in a header.

## Packet Types

| Constant | Value | Description |
|----------|-------|-------------|
| `TYPE_BPM` | `0x10` | Global BPM (f32 LE) — firmware only; the app sets the tempo with the host's `setBpm` |
| `TYPE_TIMESYNC` | `0x13` | Clock alignment (f32 LE, elapsed ms) — firmware only, no longer sent by the app |
| `TYPE_LAYOUT_BIN` | `0x14` | Fixtures, channels, heads (v3) |
| `TYPE_CHAN_BIN` | `0x15` | Chaser configurations per DMX channel (v2, ABI 2) |
| `TYPE_MODIFIERS_BIN` | `0x16` | Modifier instances (content plugins; v3 since ABI 7) |
| `TYPE_EFFECTS_BIN` | `0x17` | Effect motion + texture layers (effect editor; v8 since ABI 12) |
| `TYPE_INTENSITY_BIN` | `0x18` | Intensity factors of master / group dimmers (ABI 4; moved from 0x17 in ABI 5) |
| `TYPE_OVERRIDES_BIN` | `0x19` | Fader overrides on the final output (ABI 10, ADR 0005 D1) |
| `TYPE_HIGHLIGHT_BIN` | `0x1A` | Highlight blink slots on the final output (ABI 10, ADR 0005 D1) |

Removed: `TYPE_FX_BIN` (0x16, legacy effects). The worker additionally receives plugin modules (`plugin-load`) and, next to each modifiers packet, the plugin table (index → content hash); these are worker messages, not framed packets.

## Send Policy

Packets are sent **only on change**, tracked via revision counters (and input identities for 0x18–0x1A) in `engine-store.ts`. Since ADR 0005 P1 a change is dispatched in a microtask of the same task (coalesced, one dispatch per packet type per task), not on the next animation frame (see [engine.md](engine.md#engine-storets--packets-and-dispatch)):

- On engine start (and on a worker respawn / native engine rebuild): all packets, replayed by the host
- Afterwards: only the packet whose inputs changed

In steady state nothing is sent.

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

### TYPE_LAYOUT_BIN (0x14, v3)
```
[meters_per_unit: f32 LE]   // v3: meters per normalized world unit (STAGE_SIZE_METERS)
[fixture_count: u16 LE]     // 0 is valid (empty project): 6-byte payload
for each fixture:
  [group_index: u16 LE]     // position in the flat fixture list
  [id_hash: u32 LE]         // FNV-1a of the fixture id (stable seeds)
  [channel_count: u16 LE]
  for each channel:
    [dmx_index: u16 LE]     // 0-based absolute DMX address
    [channel_type_id: u8]   // see channel type table below
    [world_x: f32 LE]       // normalized 0–1 world position
    [world_y: f32 LE]
    [world_z: f32 LE]       // v3: height above the floor, same unit as x/y (fixture.positionZ)
    [resolution: u8]        // 0 = fine byte of another channel, 1 = 8 bit, 2 = 16 bit
    [fine0: u16 LE]         // dmx index of the fine byte (0xFFFF = none)
    [fine1: u16 LE]         // reserved (24 bit), 0xFFFF
    [range_min: u8]         // output remap range
    [range_max: u8]
    [head_index: u16 LE]    // beam index within the fixture (rgb / panTilt heads)
```

`world_x/world_y` are computed in `buildLayoutBin` with the beam rotation transform (strips: the LED group's center on the sampled curve). The engine groups channels with equal `(group_index, head_index)` into heads and detects their color system (RGB, RGBW, RGBA, CMY) and pan/tilt pairs.

Per fixture 8 bytes, per channel 24 bytes. Example: 20 fixtures × 4 channels = `5 + 6 + 20×8 + 80×24` = **2,091 bytes**.

v3 (ABI 1.3) added `meters_per_unit` and `world_z`. The engine derives the *room* (bounding box of all channel x/y) from the layout and passes it to plugins as `Frame.worldAspect`/`worldDepth`/`metersPerUnit` and per-sample `Sample.z`/`u`/`v` (see `architecture/adr/0001-*.md`, ABI 1.3).

### TYPE_CHAN_BIN (0x15, v2)
```
[entry_count: u16 LE]
for each entry:
  [dmx_index_count: u16 LE]
  [dmx_index: u16 LE] × dmx_index_count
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
[cycle: f32 LE]            // v2: common restart length of the effect, step_duration's unit (0 = none)
[length_count: u8]         // v2: own step lengths (0 = all steps last step_duration)
[step_length: f32 LE] × length_count   // step_duration's unit; missing entries = step_duration
```

v2 (ABI 2, effect-editor plan §3.1) appends the last four fields; there is no version byte, the ABI handshake guarantees both sides agree. The steps section is the sum of the step lengths; timing in [engine.md](engine.md#effect-timing-abi-2).

**SpeedConfig encoding:**
```
[mode: u8]                 // 0=Time, 1=Beat (2 = former Infinite: parsed as beat length 0 = static)
[time_ms: f32 LE]
[beat_value: f32 LE]
[beat_offset: f32 LE]
```

Channels with identical `chaserConfig` objects (all encoded fields, v2 fields included) are grouped into a single entry by `buildChannelsBin`. This is critical for packet size: if all 80 channels have the same value (common case), the packet contains just **1 entry** regardless of fixture count.

### TYPE_INTENSITY_BIN (0x18)

`u32 count; { u32 dmxIndex; f32 factor (0..1) }` — replaces the whole list; channels not listed stay at full (an empty list = no dimming). Built by `utils/engine/intensity.ts` (factor = master × covering group levels; DIMMER channels, or COLOR channels of fixtures without one). The engine multiplies the working values after the modifiers, before the range remap, so the DMX output and the 2D canvas preview both show it.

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
[version: u8]              // 3 (version 2 without the view byte and version 1 with the direction block are still parsed, view = top)
[count: u16 LE]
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
  [rank_entries: u16 LE]   // only for mode order / within_offset order
  ([fixture_index: u16 LE][rank: u16 LE]) × rank_entries
  [type_count: u8]
  [channel_type_id: u8] × type_count     // scalar targets (empty = all; rgb/panTilt: none)
  [mask_bytes: u16 LE]                   // 0 = all fixtures
  [mask: u8] × mask_bytes                // bit i → fixture with group_index i
  [param_count: u16 LE]
  [param: f32 LE] × param_count          // manifest params, encoded in schema order
```

Instances whose plugin manifest is unknown to the client are skipped until the plugin resolves. Ranks are resolved in TS (`resolveDistribution`, on the fixture origins projected onto the instance's view face) and sent for targeted fixtures only. The handle (`origin`/`end`) is in the canvas coordinates of the instance's face (see *View faces* below). Params are encoded by `encodeParams(schema, values, { ticks: rankCount })` (`@pixelmapper/plugin-toolchain/params`): number/int/bool/enum(index)/angle 1 slot, point 2, color 3, curve 128 (LUT over its domain), gradient 33, steps 18. Fixed size per instance: 67 bytes + 4 × rank entries + types + mask + 4 × params.

**Size budget:** the u16 frame length caps the payload at 64 KB (the encoder throws beyond). Example: 8 ordered Wave instances on 200 fixtures (two curves each) stay below 16 KB.

### TYPE_EFFECTS_BIN (0x17)

Motion and texture of the effect editor (plan §3.2); steps stay in 0x15 (step gradients are baked into the step values by the host, `app/utils/effects/gradient-bake.ts`). Built by `buildEffectsBin(effects, fixtures, groups)` (`groups` = `sidebarPatternGroups(sceneNodes)` for the pattern `group` unit and the "fixtures in each group" repeat).

Version 2 (ABI 3, Phase 5) added the segment `width` and `rank_count` and the texture `area`. Version 3 (ABI 6, pattern units, plan §4.7) adds a `head` to every rank entry, so a pattern can number single heads. Version 4 (ABI 7, view faces plan Phase 5) added one `view` byte per effect. Version 5 (ABI 8, per-element view faces) moves it to every motion segment and texture (the effect has none). Version 6 (ABI 9, element blend modes) adds a `blend` byte and the timeline `row` to every motion segment and texture. Version 7 (ABI 11, motion features) adds kind 4 = pulse and a tail after every segment's rank list: pass, rotate arms / twist, expand origins (handles or random) and the easing curve LUT (`app/utils/connectors/effects-motion-wire.ts`, `rs-engine/core/src/motion_front.rs`). Version 8 (ABI 12, texture features) adds the noise param slot 6 `drift` and a tail after every texture's params: unit, sparkle mode, wave shape / offset, the arrow and the resolved unit table (`app/utils/connectors/effects-texture-wire.ts`, `app/utils/effects/texture-units.ts`, `rs-engine/core/src/texture_units.rs` / `texture_wave.rs`); the engine accepts only version 8.

```
[version: u8]              // 7
[count: u16 LE]
for each effect:
  [key: u32 LE]            // FNV-1a of the effect id (texture seeds)
  [type_count: u8]
  [channel_type_id: u8] × type_count     // the category's channel types (CHANNEL_CATEGORIES)
  [mask_bytes: u16 LE]                   // always sent by the encoder (0 = all fixtures)
  [mask: u8] × mask_bytes                // bit i → fixture with group_index i
  [motion timing]                        // timing = SpeedConfig, [playback: u8], [cycle: f32 LE]
  [texture timing]                       //   cycle: common restart in the layer's unit (0 = none)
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
    [rank_count: u16 LE]                 // v2: distinct folded ranks (s = rank / rank_count)
    [rank_entries: u16 LE]               // pattern only: ranks resolved + folded in TS (effects/pattern.ts)
    ([fixture_index: u16 LE][head: u16 LE][rank: u16 LE]) × rank_entries
                                         // v3: head = beam index (layout head index), 0xFFFF = every head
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
    [unit_count: u16 LE]                 // v8: resolved units (0 = every head on its own)
    for each unit:
      [id: u32 LE]                       //   stable seed of the unit
      [x, y: f32]                        //   representative position (fixture / group / rig / cell center), texture's face
      [phase: f32]                       //   alternate phase 0–1
    [entry_count: u16 LE]
    for each entry:
      [fixture_index: u16 LE]            //   layout index
      [head: u16 LE]                     //   beam index, 0xFFFF = every head of the fixture
      [unit: u16 LE]                     //   index into the units (≥ unit_count: ignored)
```

Sizes: 47 bytes per effect + types + mask, 100 per segment (+ 6 per rank, + 8 per further expand origin, + 256 with a drawn easing curve), 215 per texture (+ 16 per unit, + 6 per unit entry).

**Texture features (v8):** defaults (unit pixel without a table, flash, hard, offset random with `scatter` — the encoder sends None when scatter is 0 —, no arrow, drift 0) reproduce v7 bit for bit. *Units*: a head with an entry (a head entry wins over a whole-fixture entry) uses the unit's seed (`unit_seed(id, texture key)`), position and phase; a head without one keeps its own per-head seed and position. Anchor weights (area, front) stay per head. The host sends a table for every unit but pixel, and for a pixel wave with the Alternate offset (per head, phase = (fixture index + head index) parity). *Noise arrow*: patch scale `1 / len` instead of `lerp(8, 2.5, coherence)` and patches sampled at `p − dir × drift × len × 2 × beat` (drift 1 = two patch lengths per beat); the host sends the default arrow (rig center, +x, length `1 / lerp(8, 2.5, coherence)`) when only `drift` is set. *Sparkle dropout*: n = 1 − flash level. *Wave*: `x = p + offset`, offset none 0, random `scatter × hash01(seed, 3)`, alternate = unit phase, direction `−(sample − from)·dir / len`; `f = frac(x)`, hard `f < flash`, soft `0.5 + 0.5 cos 2πf`, pump `(1 − f)^2.2`.

**Motion features (v7):** defaults (through, 1 arm, twist 0, handles, no origins, no curve) reproduce v6. *Pulse*: s = 0 for every sample, `level = envelope(frac(local × repeat))` on the raw (uneased) progress. *Pass*: with fill / clear the level is `fill = 1 − smoothstep(f − w, f, s)`, `f = q × (1 + w)`, `w` = the envelope's attack share, s clamped to 0–1 (0 at q = 0, 1 at q = 1; clear = 1 − fill); hold / release / gap / repeat do not apply and a rotate makes one non-cyclic turn. *Easing curve*: `q = lut(local)` instead of the easing enum (any kind except pulse; not monotonic). *Arms / twist* (rotate, through): `s += twist × distance`, `phase = (q × repeat − s) × arms`. *Expand origins*: the level is the max over all origins of the per-origin level (s = distance / radius); one after another gives origin j the slot `j/(n+1) … (j+2)/(n+1)` of the progress; random draws `origin_count` origins per pass at `bounds` (hash of seed, pass, origin), offset by j / count and faded out over their pass; clear = 1 − the combined fill.

**Element blend (v6):** the parser sorts segments and textures by `row`, highest first (stable; texture seeds keep the wire index), and composites them bottom → top (`rs-engine/core/src/blend.rs`). Motion starts at 0 and blends each active content segment's value `v` (strength × envelope × spot falloff; 0 where a pattern has no rank), then multiplies by every multiply (Intersect) segment's `v` and every subtract segment's `1 − v` whatever their row; textures start at 1 and blend each gain `1 − k × (1 − n)` (textures with `k` 0 at a sample are skipped), and the mask is scaled by the texture result. Inactive elements are transparent. The defaults (motion `add`, texture `multiply`) reproduce v5. 60 color effects with two segments and one noise each on 300 fixtures stay below 25 KB. The engine rejects other versions, truncated payloads and trailing bytes (-1).

### View faces (0x16 v3, 0x17 v5)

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

After the initial sync, only changed packets are sent. Moving a single fixture → only `TYPE_LAYOUT_BIN` + `TYPE_CHAN_BIN` resent. Changing a modifier → only `TYPE_MODIFIERS_BIN` resent. Changing an effect's motion or texture → only `TYPE_EFFECTS_BIN` resent.
