# Effect Editor: Steps · Motion · Texture — Implementation Plan

Status: **implemented, phases 1–5** (2026-10-31, branch `feat/effect-editor`, not committed). Parked per §6: agents/operations, content plugins as textures, pan/tilt tab. Source concept: the design doc "Effekt-Editor: Steps · Motion · Texture" (rules are referenced by its numbers, e.g. *rule 24*). This plan records the decisions taken since and maps every phase onto the code.

## 1. Decisions

| # | Decision | Consequence |
|---|---|---|
| D1 | Every programmed category of a fixture set **is a chaser**. "A scene that becomes an effect" goes away: a single color is a chaser with one step. | The panel always shows the three layers; the simple case is one step, no motion, no texture. |
| D2 | **Modifiers stay as the engine concept, but leave the UI.** The user edits Steps, Motion and Texture; nothing in the UI says "modifier". | Modifier cards, stacking, recipes and the distribution UI are removed. The plugin runtime, `TYPE_MODIFIERS_BIN` and `plugins/` stay untouched. |
| D3 | **Agents, operations and AssemblyScript are parked** and redone in a few days (agents will add elements to the three layers instead of modifiers). | Phase 1 deregisters the `modifiers.*` mutation operations so agents cannot create invisible legacy modifiers. `observe`, the effect-authoring skill and `evals/effects` are out of date until then. |
| D4 | **The effect always loops and is always live; there is no transport.** The timeline shows where the loop is; you wait for it to come around. Every edit (moving, resizing, offsets) is visible on the canvas and the output right away. | No solo preview (rule 8), no scrubbing of the playhead (rule 11), no Play/Pause. Canvas and DMX output stay one engine with one clock, so no preview/output split is needed. Moving and resizing elements and layer offsets are unaffected (see D11). |
| D5 | **Timing works exactly as today** (`SpeedConfig`: beat or time mode, beat value, beat offset, `timeMs`; phase from the global clock). The only additions: the length can also be **typed as a number** besides the dropdown, and the **playback** mode (loop, pingpong, once-hold). `infinite` is removed. | `SpeedControl.vue` stays the timing row of all three layers. No per-effect start time in the engine. Layers with the same unit restart together at the end of the longest one; layers with different units run separately (§2.3). |
| D11 | **Positioning in time stays fine-grained.** Elements are placed and sized freely inside their layer (e.g. a 2-beat segment at beat 3 of an 8-beat motion). Offsets go down to 1/16 beat, like today's `beatOffset`. | Snapping (rule 27) uses a grid of 1/16 beat besides element edges; Alt disables it. |
| D6 | **Steps may have different lengths.** "Step length" keeps its meaning (the length of one step, applied to all steps); dragging a step edge in the timeline gives that step its own length. | `ChannelChaserConfig` gets optional per-step lengths; packet 0x15 changes (ABI bump). |
| D7 | **Pan/tilt is built with the same model for now**; a dedicated movement tab with 3D tools comes later. | The motion mask only scales intensity channels (color and dimmer); other channel types pass through unchanged. |
| D8 | **Auto-open of the timeline** (rules 18–22 as written): the timeline opens when a layer of the shown effect grows from one to two elements (e.g. a second color in a fresh preset), and when an effect is opened or a tab is switched to whose layer already has ≥ 2 elements. Closing it with × marks the effect as **manually closed**; from then on only the timeline button opens it (which clears the mark). It never closes on its own. | Per-effect flag `manuallyClosed` in the editor store: session only (a reload clears it), not persisted, no undo. Changes by agents or collaborators trigger it like local edits. |
| D9 | **The timeline overlays Raw/2D/3D on purpose.** | Nothing to solve; the view switcher is reachable again after closing. |
| D10 | Breaking changes are fine (no users). | Old `modifiers` in a project are dropped on load; no migration. |

### Rules changed by the decisions

- Rule 8 (solo preview), rule 11 (scrub), the playhead as a snap target in rule 27 and Play/Pause in the timeline header: **dropped** (D4). Moving and resizing elements (rule 23) stays.
- Rule 17 (texture starts at the playhead): the playhead keeps moving, so a new texture **covers the whole section** instead; the user then drags it into place.
- Rule 27: snaps to a 1/16-beat grid and to element edges (D11).
- Rules 18–22: kept as written (D8); the flag lives for the session only.
- "Ausgewählt heißt sichtbar": still holds, but means *handles and glyph visible*; the movement itself is the running loop.

## 2. Target model

### 2.1 Where the data lives

**Steps stay on the channels** (`ChannelChaserConfig`), like today. The panel's Steps layer is a view over the chaser of the edited channels, as `use-chaser-steps.ts` already does. This keeps presets, preset variants, the live color variants and color wheel (`color-override-ops.ts`), the channel list and the Universe inspector working unchanged.

**Motion and texture live on a new `Effect` entity** in the project, next to the channels. It replaces the role `ModifierInstance.targetFixtureIds` plays today.

```ts
// app/utils/effects/types.ts
/** Shared timing of one layer (steps, motion, texture): today's SpeedConfig + playback (D5). */
interface LayerTiming {
  speed: SpeedConfig;                         // mode 'beat' | 'time' (infinite removed), beatValue, beatOffset, timeMs
  playback: 'loop' | 'pingpong' | 'once-hold';
}

/** Motion + texture of one category on a fixture set. Steps live on the channels. */
interface Effect {
  id: string;
  category: ChannelCategoryKey;               // 'color' | 'dimmer' | … (channel-categories.ts)
  fixtureIds: (string | number)[];
  motion: { timing: LayerTiming; items: MotionSegment[] };   // empty = mask 1 everywhere
  texture: { timing: LayerTiming; items: Texture[] };
}

interface MotionSegment {
  id: string;
  start: number; end: number;                 // progress 0..1 within the motion section
  row: number;                                // timeline row; overlapping segments blend bottom → top (rule 24)
  blend?: ElementBlend;                       // against the rows below; absent = add (textures: multiply)
  kind: 'travel' | 'expand' | 'rotate' | 'pattern';
  origin: Vec2; target?: Vec2; radius?: number;
  front: 'band' | 'ring' | 'spot';
  envelope: { attack: number; hold: number; release: number; gap: number; repeat: number };
  easing: Easing;
  pattern?: { order: 'spatial' | 'group' | 'index' | 'random'; every: number };
  strength: number;
}

interface Texture {
  id: string;
  start: number; end: number;
  kind: 'noise' | 'sparkle' | 'strobe';
  anchor: 'progress' | 'front' | 'space';
  strengthCurve: { pos: number; value: number }[];
  params: Record<string, number>;             // noise: frequency, variation, coherence, sync, hardness
  presetId?: string;
}
```

`ChannelChaserConfig` (`app/utils/engine/types.ts`) keeps `stepDuration` and `fadeDuration` and gains three fields (D5, D6):

```ts
interface ChannelChaserConfig {
  stepValues: number[];
  stepsCount: number;
  activeEditStep: number;
  isPlaying: boolean;
  stepDuration: SpeedConfig;    // unchanged: "Step length" = default length of every step
  fadeDuration: SpeedConfig;    // unchanged
  stepLengths?: number[];       // NEW: own length per step (in stepDuration's unit); absent = all equal
  playback: 'loop' | 'pingpong' | 'once-hold';   // NEW
  cycle: number;                // NEW: common restart length of the owning effect in stepDuration's unit; 0 = none
}
```

The steps section is the sum of the step lengths. `cycle` is written by the host whenever a layer length of the effect changes, so the engine can restart steps together with motion and texture of the same unit without knowing the effect.

### 2.2 Effect identity

An effect is **one layer** of one category on a fixture set: `Effect.layer` is `steps` | `motion` | `texture`, keyed by `(category, layer, fixture set)`. A fixture belongs to at most one effect per (category, layer) — it is in "Motion A" or "Motion B", never both, and independently in one texture effect. A motion effect holds any number of segments (rows stack as before); a texture effect only textures; a `steps` effect only the step gradients (the steps themselves stay on the channels). The unused layer states stay empty, so the engine packet keeps its shape and the engine stacks a fixture's effects multiplicatively. Editing reuses the split rule that `use-chaser-modifiers.ts` (lines 108–135) applies to modifiers today:

- The selection equals an effect's fixtures → edit that effect.
- The selection is a subset of an effect → on the first edit, the selected fixtures move to a copy of the effect; the rest keep the original.
- The selection spans several effects or none → on the first edit, a new effect is created for the selection, taking those fixtures out of their old effects; empty effects are deleted.

Opening the panel never splits; only the first edit does (one undo step together with the edit). The rest of a split gets fresh element ids, so element ids stay unique among the effects a selection shows.

**Groups and assign mode (2026-11-06).** A selection can touch several effects of one layer. The timeline shows each as its own group (`effectsForSelection`, `useActiveEffect().groups`); a second label line names the group's fixtures when it does not cover exactly the selection — a sidebar group's name, a single fixture's name, else "3 of 5" (`app/utils/engine/fixture-set-label.ts`, shared with the preset row labels). Nothing is focused automatically. Selecting a motion segment / texture focuses its group (`focusedEffect`): edits go to that effect, narrowed to its selected members (`resolveEffectForEdit(…, { focusedId })` — all selected → in place, else the selected members are split off; the other effects of a mixed selection stay untouched). Assign mode is explicit: the selected (focused) effect group shows an assign button (group icon, right of its label; `effectEditorStore.assigning`) that starts the mode for it. While it is on, canvas clicks follow the selection rules (`resolveClickSelection`): a click works on the outermost sidebar group of the fixture, a double-click one level deeper — the first click applies at once and is undone when the double-click follows, so one undo step remains (`composables/effects/use-effect-membership.ts`). A node that is not fully in the effect joins it, else it leaves (`assignMembers`): joining fixtures leave their old effect of that layer, which is remembered per fixture (`effectEditorStore.assignOrigins`); leaving fixtures go back there, re-created if it emptied meanwhile. Only the edited layer changes, joining fixtures outside the selection are added to it, and an effect left without fixtures is deleted. The pointer shows a "+ Front → Motion · Back" / "− …" badge over fixtures before the click. Esc, a tab switch, closing the panel or losing the target end the mode; plain clicks without it change the selection as always. The canvas outlines members in the selection yellow and selected non-members nearly black (`WasmCanvas.set_effect_focus`, `EffectRole` in `rs-engine/canvas`).

The editor store's session key is the selection (`panelSelectionKey`: category + fixture ids), not an effect id, so splits and creates never re-key it; a selected motion/texture element the next selection still shows is carried over (`openEffect`), which keeps member mode on while clicks grow the selection.

**All channels (2026-11-06).** For selections with more than one channel category (e.g. a moving head: Color + Position), the timeline header shows an "All channels" toggle (`effectEditorStore.allChannels`). When on, the edited category and every other programmed category of the selection (default-only ones stay hidden, `utils/effects/programmed-categories.ts`, shared with the panel's modified marks; the toggle only shows when there is one) are shown in the panel's category order (`TimelineInput.order`; the edited one keeps its place), each with its own steps and groups on the shared axis (`TimelineInput.others`, keys prefixed `<category>/`, `TimelineLayer.main = false`, steps playhead from `TimelineLayer.chaser`) beside a track rail with the category's icon (the edited one light). The further categories are read-only; a press on a block, label or rail asks the panel to open that category (`requestCategory`), and `useActiveEffectSync` selects the pressed element / switches the tab once the new session is open. Snapping uses the edges of every group and category, also off the beat grid (a drag only drops its own edges).

**Timeline height.** The lanes scroll (sticky ruler) inside a height limit: a third of the canvas area by default, so fixtures stay reachable; the grip on the timeline's top edge resizes it between 140 px and the full canvas height (`effectEditorStore.timelineHeight`, session).

**Cycles with layer effects.** Each effect restarts with its own layer and the representative steps (`effectCycle`, sent per effect in packet 0x17). A chaser restarts with the longest of all effects its fixture is in (`applyEffectCycles`); the timeline axis spans the longest section over the steps and every group, each group repeats on its effect's cycle.

### 2.3 Timing math (shared by Rust and TS)

The phase is today's `speed_phase` (`phase.rs`): beat mode `(beatTime + beatOffset) / beatValue`, time mode `timeMs / speed.timeMs`. New is only the common restart and the playback mode:

```
length       = layer length (steps: sum of step lengths) in its unit
cycle        = max length over the effect's layers with the same unit
c            = clock mod cycle                     (clock = beatTime + beatOffset, or timeMs)
n, p         = floor(c / length), frac(c / length)
loop         → p
pingpong     → n odd ? 1 − p : p
once-hold    → n ≥ 1 ? 1 : p
```

Elements map their `start..end` onto `p`, so a 2-beat segment from beat 3 in an 8-beat motion is `start = 3/8, end = 5/8`.

**Mixed units:** layers that share a unit share a cycle and restart together. A layer in time mode and a layer in beat mode run separately and drift apart after a tempo change. That is accepted (time mode is mostly used for slow color fades).

One set of test vectors (`timing_vectors.json`) is checked by `cargo test` and Vitest, like `distribution_table.json` today.

## 3. Engine (rs-engine-core)

### 3.1 Chaser (packet 0x15 v2)

- `ChaserConfig` (`types.rs`) gains `step_lengths`, `playback` and `cycle`; `chaser_value` (`engine.rs:464`) keeps its timing and adds §2.3 plus the per-step lengths. Fade stays as today.
- The encoding in `binary-encoder.ts` and `bin_protocol.rs` appends `[playback u8][cycle f32][length_count u8][f32 × n]`; `binary-protocol.md` documents v2.
- `infinite` is removed (a single step is static) in `SpeedConfig`, `SpeedControl.vue` and `phase.rs`.

### 3.2 Effects packet `TYPE_EFFECTS_BIN` (0x17)

```
[version: u8 = 1]
[count: u16]
per effect:
  [key: u32]                         // FNV-1a of effect id
  [type_count: u8][channel_type_id: u8] × n   // category channel types
  [mask_bytes: u16][mask: u8] × n             // fixture group_index bitmask
  [motion timing][texture timing]             // SpeedConfig (as in 0x15), playback u8, cycle f32
  [segment_count: u16] per segment:
    start f32, end f32, kind u8, front u8, origin xy f32, target xy f32, radius f32,
    attack/hold/release/gap f32, repeat u16, easing u8, strength f32,
    pattern order u8, every u8, [rank_entries u16 ([fixture u16][rank u16]) × n]
  [texture_count: u16] per texture:
    start f32, end f32, kind u8, anchor u8, strength LUT 32 × f32, params 8 × f32
```

`ENGINE_ABI_VERSION` (Rust `lib.rs` and `engine-abi.ts`) goes from 1 to 2 with 3.1 and 3.2 together.

### 3.3 Render stage

New module `effects.rs` (plus `motion.rs`, `texture.rs`), called in `EffectEngine::render` **after the chaser base values and before the legacy modifiers**:

1. For each effect, collect the targets as `collect` does for modifiers (channel types + fixture mask; RGB heads as one sample).
2. **Mask** per sample: if there are no segments, 1. Otherwise the active segments (window `start..end` on the motion progress) composited bottom → top by timeline row with their blend mode, starting from 0 (`blend.rs`, ABI 9); with only `add` this is the sum clamped to 0..1; outside every segment 0 (gap = no light, rule 24).
   - Segment value: `q` = eased progress inside the segment window; `s` = spatial position of the sample from `distribution.rs` (`travel` → linear origin→target, `expand` → radial with `radius`, `rotate` → conical, `pattern` → order with ranks); `phase = q × repeat − s`; envelope over `frac(phase)` with the normalized attack/hold/release/gap; `phase` outside 0..repeat → 0. The value is `strength × envelope`.
   - `front: spot` = band × a perpendicular falloff (Phase 5).
3. **Apply the mask** to intensity channels only (D7): color channels and dimmer are multiplied; other channel types pass through.
4. **Textures**: for every active texture (window on the texture progress), `v ← v × (1 − k × (1 − n))`, with `n` the texture value 0..1 and `k` the strength curve at the texture's local progress. Several textures composite their gains `1 − k × (1 − n)` bottom → top with their blend mode, starting from 1; with only `multiply` (default) they multiply one after another.

Noise is a native Rust port of the math in `plugins/noise` (same params, presets as reference values). The question of whether textures later become content plugins again is parked (D3).

Tests in `effects_tests.rs`: an empty motion layer gives mask 1, a gap gives 0, overlapping segments add up and clamp, envelope pause, repeats, pingpong, once-hold, offset, cycle cut, intensity-only masking, and a texture strength curve.

## 4. Front end

### 4.1 State

| File | Content |
|---|---|
| `app/utils/effects/types.ts` | §2.1 types and defaults |
| `app/utils/effects/timing.ts` | §2.3 (pure, test vectors) |
| `app/utils/effects/effect-identity.ts` | §2.2 lookup and split (pure) |
| `app/utils/effects/editor-state.ts` | Pure reducer: tab, selection `{ layer, id } \| null`, remembered selection per tab, tool, timeline open, `manuallyClosed` per effect (D8). Enforces the "Grundgesetz" and the "Darf nie passieren" list; one test per rule. |
| `app/stores/effect-editor-store.ts` | Pinia wrapper around the reducer (UI state only, not persisted, no undo — rule 30) |
| `engine-store.ts` | `effects: shallowRef<Effect[]>`, watcher → `buildEffectsBin` + revision, dispatch like 0x16 |
| `app/components/engine/commands/set-effect-command.ts` | Snapshot command `SetEffect { effectId, before, after }` (one undo step per finished action; drags coalesce like `SetFixtureKindConfig`). Split/create/delete run as a `CompositeCommand`. |

**Persistence and sync:** `effects` goes into `serialize.ts` and the project snapshot; `SetEffect` is registered as a serializable command; the sync rebase adapter and the 3-way merge treat `effects` as a list keyed by `id` (like the modifiers today in `app/utils/sync/sync-rebase.ts`). Old `modifiers` are dropped on load (D10).

**Presets:** `PresetCategory.modifiers` becomes `PresetCategory.effect?: Effect` (snapshot of motion and texture). `preset-apply.ts`, `preset-diff.ts` (variants) and `preset-resolve.ts` follow. Steps are already in `channels` (with the new chaser fields).

**Live:** `button-runtime.ts:70` ("one pass of a preset") uses the longest `total` of the preset's effects. `apply-mapping.ts` effect-param mappings are parked with the agents (D3).

### 4.2 Panel

`CategoryEffectsManager.vue` keeps its role as the category section and gets the three-way segmented control. Each tab is its own component.

| Component | Content |
|---|---|
| `effect-panel/LayerTimingRow.vue` | Length, offset, playback (one component for all three layers) |
| `effect-panel/ElementChips.vue` | Chips + "+", counter on the tab label when > 1 |
| `effect-panel/StepsTab.vue` | `ChaserStepsList` + color controls as today, with the timing row on top |
| `effect-panel/MotionTab.vue` | Empty state ("Drag an arrow on the canvas to add motion."), kind, front, envelope, easing, strength |
| `effect-panel/EnvelopeEditor.vue` | Four draggable points (attack, hold, release, gap) + repeat |
| `effect-panel/TextureTab.vue` | Empty state, preset, params, strength curve, anchor (Phase 5) |

All UI strings are in English (Travel, Expand, Rotate, Pattern; Bar.Beat as `8.2`).

**Removed in Phase 1:** `ChaserModifiersList.vue`, `modifier-card/`, `ModifierGenericFields.vue`, `distribution/` UI, `canvas-hints/ModifierCanvasHandles.vue`, `use-chaser-modifiers.ts`, `pinned-modifiers-store.ts`, `distribution-tool-store.ts`, recipe thumbnails, the "add modifier" and "plugin library" dialogs. `ParamForm` stays (fixture kinds use it).

### 4.3 Canvas

- **Toolbar:** the alignment bar (`FixtureWorkspace.vue:214`) becomes `CanvasToolbar.vue`, same position and style. While the panel shows a category it holds the tools of the active tab (rule 14: a tool stays active until it has created an element, then falls back to Select); otherwise it holds the alignment tools as today.
- **Hit-testing:** `FixtureCanvas.vue` asks `effect-editor-store` whether fixtures are selectable (Steps tab only, rule 13). In the Motion and Texture tabs fixtures get no hover or drags, but with the Select tool a click on another fixture moves the fixture selection (the panel stays open on it, same tab) and a click on empty canvas clears it, which closes the panel (`canvas-tools/fixture-click.ts`). With any other tool armed the click belongs to the tool. Closing the panel (`closeEffect`) resets the editor to the Steps tab with the timeline closed, so the next opening starts fresh; rule 19 re-opens the timeline once Steps has ≥ 2 steps.
- **Overlay** `EffectCanvasOverlay.vue` (HTML over the canvas, world↔screen helpers from `canvas-hints/canvas-hint-geometry.ts`): glyphs for every segment (arrow, point + ring, rotation arc); the selected one is fully visible with its handles, the others faded (wireframe 2). Dragging a handle updates live and commits one `SetEffect` on release (rule 10). Esc during a drag restores the drag-start state (rule 7).
- **Gestures:** Arrow = drag origin→target (`travel`), Point = click (`expand`, ring handle for the radius), Rotate = click the center, Pattern in Phase 5. New segments follow rules 15/16 (fills an empty layer; otherwise the last segment is halved, and the start snaps to the previous end point when it begins near it).
- The 3D view and Raw view show no tools (2D only); the panel and the timeline still work.

### 4.4 Timeline

| File | Content |
|---|---|
| `app/utils/effects/timeline-layout.ts` | Pure: total length, originals + ghost copies, cut edges, pingpong mirroring, once-hold continuation, offset gap, row assignment for overlapping segments/textures, snap targets (beats, every element's start and end in all layers). Tests. |
| `effect-timeline/EffectTimeline.vue` | Overlay: `absolute bottom-4`, from the left edge of the canvas to the left edge of the panel; panel surface color; slides in from the panel; header `Bar.Beat` + close. Registered in `FLOATING_OVERLAY_SELECTORS`. |
| `effect-timeline/TimelineRuler.vue`, `TimelineGroup.vue`, `TimelineBlock.vue`, `TimelineGhost.vue` | Ruler in bars and beats; one group per layer (active expanded, others narrow and greyed); steps with fade ramps, segments with a kind icon, textures with their strength curve |
| `effect-timeline/TimelineButton.vue` | Floating button at the panel's bottom-left edge; hidden while the timeline is open |
| `app/composables/effects/use-effect-clock.ts` | Playhead position per layer from the frame message's beat time and elapsed ms (§2.3) |

The worker adds `beatTime` to each frame message (`engine-worker.ts` → `EffectEngine.onFrame`), so the playhead uses the engine's clock and does not run its own.

**Mixed units in the timeline:** the ruler and the playhead follow the **active tab's layer**. Layers with the same unit share that playhead. A layer with the other unit is drawn at the current BPM, without cut edges and without a playhead; switching to its tab moves the playhead to it. The exact look is settled in Phase 3 (open: a small own marker for the inactive unit).

**Logic modules (non-visual, implemented before the components):** all pure and tested next to them; the components only render their output and call the edits.

| Module | Content |
|---|---|
| `app/utils/effects/timeline-layout.ts` | `computeTimelineLayout({ effect, steps, activeLayer, bpm })` → axis unit and total (common cycle of the active unit), per layer: passes (original, ghosts, `cut`, `mirrored`, once-hold `hold`, axis wrap `clipStart`/`clipEnd`), `offsetGap`, blocks with compacted rows, step fade width, `foreignUnit`. Projection helpers `progressToAxis`, `axisToProgress`, `projectSpan`. Re-exports snapping and ruler. Static steps (one step / not playing) are always shown and drawn once over the whole axis (no repetitions, no end handle, no axis length of their own); `singleStepSpan` gives that length and `splitSingleStep` (step-edits) shares it between the first two steps (timeline double-click / "+" and the panel's "+"). |
| `app/utils/effects/timeline-snap.ts` | `snapTargets(layout, { exclude, grid })` (1/16-beat grid + every element edge of all layers incl. repetitions) and `snap(value, targets, threshold, altKey)` (rule 27). Timeline drags use the element edges only; the grid comes from the zoom (`timeline-view.ts`). |
| `effect-timeline/timeline-view.ts` | Zoom window: `ViewState { zoom, start }` → `resolveView` (clamped, zoom kept when the axis length changes), `zoomAt` (around an anchor), `panBy`, `maxZoom` (window ≥ 1 beat / 250 ms), `axisPct`, `viewTickStep` (= ruler tick step = snap grid). |
| `app/utils/effects/timeline-units.ts` | Beat ↔ ms at the BPM, `rulerTicks` (bars/beats or seconds), `formatBarBeat` (`8.2`), `formatSeconds`. |
| `app/utils/effects/element-rows.ts` | Row compaction and free-row search for segments and textures (rule 24). |
| `app/utils/effects/element-blend.ts` | Element blend modes: defaults per layer, panel choices, wire ids, `overlapsOtherRow` (when the Blend row shows). |
| `app/utils/effects/effect-edits.ts` | Motion/texture edits returning a new `Effect`: `addMotionSegment` (rules 15/16), `addTexture` (rule 17 as changed), `createElementAt` (rule 28), `moveElement`, `resizeElement` (rules 23/24, shared boundaries), `deleteElement` (rule 29), `setSegmentKind`, `setLayerLength`. |
| `app/utils/effects/step-edits.ts` | Chaser patches: `dragStepBoundary` (rule 25), `resizeStep`, `setStepsTotal`, `insertStepAt` (rule 28), `deleteStep` (rule 29, never the last step). |
| `app/utils/effects/timeline-playhead.ts` + `app/composables/effects/use-effect-clock.ts` | Playhead from `engine.lastBeatTime` / `lastElapsedMs`, extrapolated per animation frame; per-layer progress with the engine math, header label. |

**Offset on the timeline:** the beat offset is a phase advance (`phase.rs`: `beatTime + beatOffset`), so the timeline shows it as the exact engine timing: the axis is the clock modulo the total and a layer with an offset is shifted **left**, wrapping around the cycle. `offsetGap` is the axis range before the original's start; it holds the wrapped tail of the previous cycle (output is never empty there). This deviates from the design doc's "der Bereich davor bleibt leer", which the engine cannot produce.

**Timeline components (implemented, `app/components/engine/effect-timeline/`):**

| File | Role |
|---|---|
| `EffectTimelineHost.vue` | Mounted once in the canvas area (`<main>` of `components/engine/ProjectEditor.vue`, rendered by `pages/project/[id]/index.vue` and the dev preview `/dev/effect-editor`, so it works in Raw/2D/3D; the view switcher carries `data-overlay-root`, so switching views keeps the panel open). Shows the timeline while the panel shows an effect and `timelineOpen` is set, else the B-B button. Placement: `absolute bottom-4 z-20`, `left: 16px`, `right: 356px` (= panel `right-14` + `w-72` + 12 px, constants in `timeline-geometry.ts`); never in the layout flow, so the canvas is not moved or shrunk; overlays the view switcher (z-10). Slides out of the panel via a clip-path transition. Builds the data (`useActiveEffect`, steps re-read on `channelsRevision`, step swatches) and the edit port; installs the Delete gate. Auto-open stays in the reducer, fed by `useActiveEffectSync`; nothing here closes the timeline. |
| `EffectTimeline.vue` | Header (`Bar 7.2` / `4.4 s` + ×), ruler, groups, white playhead (`useEffectClock` via the host), dashed yellow snap guide while dragging. Clicks: select via the shared store (greyed block = tab + select in one action, ghost = original), empty = clear, double-click = create (greyed group = tab switch), "+" = like the panel's "+" chip, Esc = cancel drag / clear selection, Delete/Backspace = delete (last step protected; the key never reaches the page shortcut). |
| `TimelineRuler.vue`, `TimelineGroup.vue`, `TimelineBlock.vue`, `TimelineGhost.vue`, `TimelineButton.vue` | Ruler; one group per layer (label column, passes, blocks, "+" row, M2 unit marker); one block (step ramp + swatch, kind icon + name, strength curve; 16 px hit area for 12 px bars); hatched ghost pass with repeat / ping-pong icon and zigzag cut, once-hold dashed line; icon-only button with tooltip. |
| `timeline-drag.ts` + `use-timeline-drag.ts` | Pure drag math (move, edges, step boundary, last step end; snapping on = element edges within 6 px are magnetic (guide), otherwise the edge locks onto the visible ruler grid (moves quantize the start edge); header magnet toggles snapping (`effect-editor-store.timelineSnap`), Alt inverts it per drag) and the pointer state machine (3 px threshold, live preview, one commit on release, Esc restores). |
| `timeline-port.ts`, `use-timeline-steps.ts` | Narrow data/edit seam of the timeline; steps patches applied to every category channel and committed as one `SetChannelValuesCommand`. |
| `effect-delete-key.ts` | Rule 29 gate on `document` (bubble): on Motion/Texture, Delete/Backspace deletes the selected element or nothing, never fixtures; Steps tab unchanged. |

The overlay and the button carry `data-effect-timeline`, registered in `FLOATING_OVERLAY_SELECTORS`, so clicks on them never close the properties panel.

### 4.5 Approved UX (review 2026-10-31)

Source: the UX review page [effect-editor-wireframes/ux-review.html](effect-editor-wireframes/ux-review.html) (mockups of every variant; open in a browser). Approved variants:

| Area | Variant |
|---|---|
| Panel shell | **1A**: tabs at the very top (counter from 2 elements, "Motion 2"); TIMING group as a 2×2 grid: row 1 mode toggle + length combobox (type or pick, beats); row 2 offset dropdown + playback dropdown (Loop / Ping-pong / Once & hold with icons). Steps tab: Step Length and Fade Length share row 1. Then the element chips (steps: color swatch + number; motion/texture: kind icon + number; "+" chip at the end; trash on the right only when deletion is possible), then the properties. Timing and chips are hidden while a layer is empty. |
| Empty states | **E-B**: icon, one sentence with the gesture, one outline button ("Draw Arrow" arms the Arrow tool, "Add Noise" adds noise over the whole section). |
| Motion | **2B**: SEGMENT (kind dropdown, Strength fader) → ENVELOPE (preset dropdown + repeat number, curve with 4 horizontally draggable points, percentages below; preset shows "Custom" after dragging) → "More" (Easing). Front hidden until Phase 5; no channel choice. |
| Texture | **3B**: NOISE (preset dropdown) → STRENGTH (curve, drag points, double-click adds, Backspace deletes; labelled Bar.Beat at both ends) → SHAPE (Frequency, Variation, Hardness) → "More" (Coherence, Sync). Anchor hidden until Phase 5. |
| Toolbar | **4A**: icons only, fixed width, alignment-toolbar look; Select, separator, tab tools; active tool in primary yellow; tooltips "Arrow · drag to add Travel"; Pattern hidden until Phase 5. |
| Glyphs | **G1**: selected segment strong with handles; others at 35 %, no handles, clickable. Handles white with blue border; round = move, square = size (radius, start angle). Easing marks only when easing ≠ linear. |
| Timeline button | **B-B**: icon only (panel surface, `bottom-4`, 12 px left of the panel; tooltip "Timeline"). |
| Timeline | **T-A**: label column (active group bold with its length, e.g. "Motion · 8 bars"), active group expanded in blue with 26 px rows and a dashed "+" row, inactive groups 12 px grey (16 px hit area); ghosts hatched with repeat icon and zigzag cut edge; pingpong ghosts mirrored with ping-pong icon; once & hold as a dashed flat continuation. Header: "Bar 7.2" left; fit (only while zoomed in), snap magnet and × right (zoom by pinch / Cmd+wheel around the pointer, keys `+`/`-`/`0`; wheel scrolls a zoomed timeline; thin scrollbar under the lanes, always reserved so zooming never changes the height). White playhead; dashed yellow snap line only while dragging. |
| Mixed units | **M2**: the layer in the other unit gets a small marker only in its own lane, plus a clock icon and its length ("6.0 s") in the label. |

Open questions resolved with the review's proposals: the "+" chip arms the Arrow tool (Motion) / adds Noise (Texture); Select stays in the Texture toolbar; typed length in beats, timeline labels in bars; time-mode layers show seconds in header and ruler; changing kind keeps the origin and maps tip distance ↔ radius; envelope presets Soft Wave, Chase, Pulse, Single Pass; the layer offset is set in the panel only.

### 4.6 Approved UX, Phase 5 (review 2026-10-31)

Source: [effect-editor-wireframes/ux-review-phase5.html](effect-editor-wireframes/ux-review-phase5.html). Approved variants:

| Area | Variant |
|---|---|
| Gradient on the canvas | **Mix of O-B and O-C**: a thin, semi-transparent gradient ribbon along the line (narrow enough not to hide the fixtures, ~6 px), with the end points as round handles filled with their stop color (white border) and middle stops as smaller colored dots on it; selected stop with a yellow ring. Double-click on the line adds a stop, Backspace deletes. Visible in the Steps tab while the selected step is a gradient. |
| Gradient in the panel | **S-B**: no Solid/Gradient switch; the COLOR group becomes GRADIENT with a stop bar + the color wheel for the selected stop; "Make solid" in the group header (keeps the selected stop's color); one stop left = solid again. Re-dragging the Gradient tool on a gradient step moves only the line and keeps the stops. Chips and timeline blocks show a gradient swatch. |
| Fill | **F-A**: dropped (deliberate deviation from the concept table). |
| Pattern | **PT-A + N-A + R**: tool = drag a line (order by projection, symmetry detected); SEGMENT → ORDER (Reassign button + Every dropdown: One by one / Every 2nd / 3rd / 4th, default Every 2nd) → ENVELOPE → More (Easing, Order: Drawn · Patch order · Groups · Random). Canvas: dashed line with start/end handles, a number per fixture after folding (1-2-1-2), only while selected. Reassign session as in modifier-UX revision R1 (hint pill, clicks number 1, 2, 3…, Shift-click = same step, a drawn line orders by projection and ends the session; Enter/Esc/Done end it; one undo step). |
| Front | **FR-C**: no Front control; a square width handle across the middle of the arrow — outside the rig = `band`, dragged in = `spot` with that width (two dashed edges). Travel and Rotate (orbiting spot); Expand stays a ring. Replaces "Front under More" from 2B. |
| Sparkle / Strobe | **X-A**: SPARKLE (Density, Decay) → STRENGTH → More (Anchor); STROBE (Rate dropdown in beats — Hz when the texture layer is in time mode — Flash) → STRENGTH → More (Scatter, Anchor). No presets, no kind dropdown. |
| Anchor | **A-A**: dropdown under More: Everywhere · On the front (only when motion exists; follows the summed mask) · In an area; More opens by itself when a value inside differs from the default. |
| Area | **AR-A**: rectangle with a round center handle (move) and a square corner handle (size), soft edge; appears immediately when switching to "In an area"; only the selected texture shows frame + handles, others 35 %. |
| Toolbar | **TB-A**: Steps = Select | Gradient; Motion = Select | Arrow · Point · Rotate · Pattern; Texture = Select | Noise · Sparkle · Strobe; fixed width 179 px, centered. Sparkle/Strobe are one-shot like Noise. |

Open questions resolved with the review's proposals: a gradient covers the selected fixtures (stored per step on the effect with its fixture list, re-baked only for those); first drag = current step color → next step's color (white with one step); Fill dropped; Rotate gets a spot; "Groups" order = the sidebar `FixtureGroup`s in sidebar order (fixtures of a group share a number); Random uses a stored seed, choosing Random again reshuffles; Strobe in time mode shows Hz; "On the front" follows the summed mask; the Texture "+" chip still adds Noise; empty-state text "Add Noise, Sparkle or Strobe to make the value come alive."

### 4.7 Approved UX, pattern units (review 2026-11-06)

Source: [effect-editor-wireframes/ux-review-pattern-units.html](effect-editor-wireframes/ux-review-pattern-units.html). Approved variants (they extend PT-A; the order source `groups` of §4.6 is replaced by the unit `group`):

| Area | Variant |
|---|---|
| Unit in the panel | **U-A**: ORDER = "Step by" dropdown (Groups · Fixtures · Fixtures · each group · Heads · Heads · each fixture · Space) → one row that adapts: Reassign (or, for Space, the Shape dropdown) + the fold dropdown. More: Order source Drawn · Patch order · Random (hidden for Space). |
| Pattern inside each fixture | **S-A**: a line with both ends inside one multi-head fixture sets "Heads · each fixture" (also on a moved line end and on a Reassign line); leaving it while heads repeat per fixture sets "Heads". Hint pill for 2 s ("Repeats in each fixture" / "Orders across the rig"). The line is read in the frame of the fixture it starts in (rotation respected) and drawn faded in every other fixture. "Fixtures · each group" only via the dropdown. |
| Shapes in space | **SH-A**: Stripes, Checker, Rings, Diamonds, Sectors; the line gives origin and direction, a square handle on it the cell size (Sectors: 8 fixed, no handle), a round handle in its middle moves line and grid together (follow-up 2026-11-06); faint grid while the segment is selected. |
| Random and sectors | Follow-up 2026-11-06: Random is a fold (next to One by one / Every n-th), not an order source; it adds a "Lit at once" fader (units per step, 1 … the units of the largest container; each container draws its own random steps; Reassign is off). More keeps Drawn · Patch order. The Sectors shape gets a "Sectors" fader (2–32, default 8). |
| Head numbers | Follow-up 2026-11-06: digits on heads hide the live color, so they show only on demand — during Reassign, while a handle of the pattern is dragged, and on the hovered fixture. Fixture and group badges sit beside the fixture and always show. |
| Fold | **F-A**: One by one · Every 2nd / 3rd / 4th · Pairs (1-1-2-2) · Halves · Random, each with a pictogram. |

Open questions resolved with the review's proposals: single-head fixtures in "Heads · each fixture" follow the rig order (one shared partition); the cell size is its own handle (default a quarter of the line); hexagons left out; "each group" uses the same groups as the unit `group` (`sidebarPatternGroups`).

**Implemented:** model `MotionPattern { unit, repeat?, shape?, cell?, order, fold, line?, ranks?, seed? }` (`every` → `fold`, order `groups` dropped; `patternOf` falls back to defaults for unknown stored values). Resolution: `effects/pattern-units.ts` (partitions per unit/repeat, normalized container frames, head templates for Reassign in each fixture), `effects/pattern-shapes.ts` (cells), `effects/pattern.ts` (`patternRanks` → entries per fixture or head, `patternNumbers`, `patternGhostLines`, `patternSpace`, `autoPatternRepeat`, edits), `effects/pattern-fixtures.ts` (beams → heads via `beamWorldPx`). Heads cluster by their own pitch (`RankSpacing 'every'` in `distribution/order.ts`). Packet 0x17 v3 (ABI 6): rank entries carry a head (`0xFFFF` = whole fixture); engine `Segment::head_ranks`, `mask(…, head, …)`. Panel: `PatternOrderGroup.vue`, `use-pattern-panel.ts`, `pattern-pictograms.ts`, option lists in `element-kinds.ts`. Canvas: `pattern-canvas.ts` (head digits, thinned from 160 heads, none above 600; Reassign hit on heads; grid view; `moveLinePatch`), `PatternCanvasExtras.vue` (grid, ghost lines, cell handle), `use-pattern-canvas.ts` (overlay wiring, auto repeat + hint).

### 4.8 Motion features (2026-12)

Pulse kind, Pass, easing curve, rotate arms / twist, expand with several or random origins, pattern shapes Voronoi / Hex (design: *Motion-Erweiterungen* in [effect-editor-design.md](effect-editor-design.md); approved sketch `effect-clusters.html`). Every new field is optional; absent = the behaviour before, so old projects, presets, layer presets and synced data load unchanged.

| Feature | Model (`MotionSegment`) | Panel | Canvas | Engine |
|---|---|---|---|---|
| Pulse | `kind: 'pulse'` (default envelope Breathe × 4) | Kind select; Envelope + Repeat (presets Blink, Breathe, Flash); no More | One-shot "Pulse" tool (`addSegmentOnTop`), no glyph | `MotionKind::Pulse`, s = 0, cyclic on raw progress |
| Pass | `pass?: 'through' \| 'fill' \| 'clear'` | "Pass" row in ENVELOPE; Fill / Clear show only "Edge" (attack share, `withEdge`) | — | `fill_level`, rotate one turn |
| Easing curve | `curve?: CurvePoint[]` (x time, y front) | `EasingCurveEditor.vue` (preset row + `StrengthCurveEditor`), presets `easing-presets.ts` | travel easing marks follow the curve | 128-entry u16 LUT (`curve_at`) |
| Arms / twist | `arms?`, `twist?` (turns per world unit; frame-mapped inversely) | `MotionShapeRows.vue` faders | — | phase × arms, s + twist × r |
| Origins | `origins?`, `sequence?`, `originMode?`, `originCount?`, `originSeed?` | Origin (Handles · Random), Count, Sequence | `use-expand-origins.ts`, `ExpandOriginHandles.vue` (Alt-click add / remove, select + Backspace, drag) | `Segment::expand_many`, `RandomOrigins` (bounds from the host) |
| Voronoi / Hex | `PatternShape` | Shape select + pictograms | grid sites / hexagons (`space-grid-cells.ts`), cell handle | host ranks (`pattern-shapes.ts` → `cells.ts`) |

Wire: packet 0x17 v7, ABI 11 (`effects-motion-wire.ts`, `bin_protocol.rs`). Layers / presets map `origins` as points and `twist` inversely to lengths (`layers/frame.ts`); the sync merge needs no change (new fields merge field by field). Tests: `effects_motion_tests.rs`, `binary-encoder-motion.test.ts`, `motion-features.test.ts`, `cells.test.ts`, `motion-kind-edits.test.ts`, `easing-presets.test.ts`, `frame-motion.test.ts`, `effects-motion.test.ts`, `expand-origins*.test.ts`, `space-grid-cells.test.ts`.

### 4.9 Texture features (2026-12)

Unit for every texture kind, noise arrow + drift, sparkle dropout, Strobe → **Wave** with shape and offset (design: *Texture-Erweiterungen* in [effect-editor-design.md](effect-editor-design.md); approved sketch `effect-clusters.html`, cards Noise / Sparkle / Wave / Unit). Every new field is optional; absent = the behaviour before. **Storage choice:** the kind id stays `strobe` (only labels say Wave: `element-kinds.ts`, `tool-defs.ts`, `timeline-geometry.ts`, `layers/naming.ts`), so no reader needs a normalization and stored strobes, presets, layer presets and synced data load unchanged.

| Feature | Model (`Texture`) | Panel | Canvas | Engine |
|---|---|---|---|---|
| Unit | `unit?: 'pixel' \| 'fixture' \| 'group' \| 'all' \| 'cells'`, `cells?: { shape, origin, size, angle? }` | "Unit" row; "Cell shape" (Squares · Voronoi · Hex) only for Cells (`TextureUnitRows.vue`); Cells creates a default grid over the rig (`setTextureUnit`) | grid drawn like the pattern space grid (`PatternCanvasExtras.vue`), round handle = origin, square handle = size + rotation (`texture-gizmos.ts`) | host-resolved unit table (`effects/texture-units.ts` → `texture_units.rs`): seed, position, alternate phase per unit |
| Noise arrow | `arrow?: { from, to }`, `params.drift` (0–1) | "Drift" under More (only with coherence > 0) | arrow with tail (move) and tip (direction + length) handles, shown with coherence > 0 | patch scale 1 / len, drift `len × 2 × drift` per beat |
| Sparkle mode | `mode?: 'flash' \| 'dropout'` | "Mode" row (`SparkleRows.vue`) | — | n = 1 − level |
| Wave shape | `shape?: 'hard' \| 'soft' \| 'pump'` | "Shape" row; Flash only for Hard (`WaveRows.vue`) | — | `texture_wave.rs` |
| Wave offset | `offset?: 'none' \| 'random' \| 'alternate' \| 'direction'` (absent = Random when `scatter` > 0, else None) | "Offset" row; Amount (= `scatter`, moved out of More) only for Random; Direction creates a default arrow (`setWaveOffset`) | the arrow (direction = where the lines travel, length = wavelength) | none / random / alternate (unit phase) / direction (along the arrow) |
| Presets | `presetId` | dropdown in the kind's first group for every kind (`TexturePresetSelect.vue`): Noise + Blobs, Fire (arrow up, drift), Mosaic (cells); Sparkle Twinkle, Dropouts, Glitch, Cell flashes; Wave Strobe, Tremolo, Beat pump, Checker, Scanlines | preset arrows / grids are placed over the rig | — |

Decisions: the `group` unit follows the pattern `group` unit (a fixture counts in its primary sidebar group, linked members are ignored, a fixture in no group is its own unit). Alternate phases: squares by checker parity, hex `(q − r) mod 3` (three phases), voronoi by a hash of the cell, fixtures / groups by index parity in the effect, heads (unit pixel) by (fixture index + head index) parity. Units resolve on the texture's view face; anchors (area, front) stay per head. Choosing a noise preset also resets `rate` (8) and `drift` (0) unless the preset sets them; a wave preset sets the rate (period in beats; Hz at 120 BPM in time mode). Choosing Offset Random on a wave without scatter starts it at 0.5. Matching ignores rate, drift and placement.

Wire: packet 0x17 v8, ABI 12 (`effects-texture-wire.ts`, `bin_protocol.rs`). Layers / presets map `arrow` ends and the grid origin as points and the cell size as a length (`layers/frame.ts`); the sync merge needs no change (new fields merge field by field). Tests: `effects_texture_tests.rs`, `binary-encoder-texture.test.ts`, `texture-features.test.ts`, `texture-units.test.ts`, `texture-edits.test.ts`, `texture-presets.test.ts`, `texture-features-panel.test.ts`, `texture-gizmos*.test.ts`, `frame-texture.test.ts`, `effects-texture.test.ts`, `naming.test.ts`.

## 5. Phases

Every phase ends with the gate: `bun run typecheck`, `bun run test`, `cargo test`, `bun run build`.

### Phase 1 — Model, chaser timing, tabs

1. Types, `timing.ts` + vectors, `effect-identity.ts`.
2. Chaser v2 in Rust and TS (3.1), ABI 2.
3. `effects` in the engine store, `SetEffect`, persistence, sync adapter; old modifiers dropped on load.
4. Presets snapshot effects; "one pass" uses the effect length.
5. Panel: segmented control, timing row, chips, empty states; Steps as today on chaser v2.
6. Remove the modifier UI (§4.2) and deregister the `modifiers.*` mutation operations.

**Acceptance:** Steps work exactly as before (beat or time mode, offset), plus a typed length, playback and steps of different lengths. `infinite` is gone. Motion and Texture show their empty states. No UI references modifiers. A preset round-trip keeps the steps.

### Phase 2 — Motion and the first texture

1. Packet 0x17, `effects.rs` / `motion.rs` / `texture.rs` with tests (3.2, 3.3).
2. `editor-state.ts` + store.
3. `CanvasToolbar`, hit-test gating, `EffectCanvasOverlay`, Arrow and Point tools.
4. Motion tab with the envelope editor; Texture tab with native Noise (anchor `progress`).

**Acceptance:** In the Motion tab no fixture can be selected. A dragged arrow immediately produces a running chase. "One wave, then a pause" is set with the envelope's gap. Noise makes a value flicker within the mask. The selected segment shows its glyph and handles; the others are faded.

### Phase 3 — Timeline overlay

1. Beat time in the frame message, `use-effect-clock`.
2. `timeline-layout.ts` (originals only; repetitions follow in Phase 4).
3. Timeline components, button, slide-in, auto-open (D8).
4. Selection from the timeline (rules 1–3, 5, 6) and from greyed groups with a tab switch in one click.

**Acceptance:** A second color (step) in a fresh preset opens the timeline, as does a second motion segment. After ×, neither a third element, a tab switch nor reopening the effect opens it again in this session; the button does. It closes only with ×. A click on a greyed steps block switches to Steps with that step selected. The canvas is neither shrunk nor moved.

### Phase 4 — Many elements and timing

1. Drag to move and resize (rule 23), rows for overlaps (rule 24), gapless steps (rule 25), free textures (rule 26), snapping with a guide line, Alt to disable (rule 27).
2. Double-click to create (rule 28), Delete (rule 29), undo granularity (rule 30).
3. Per-layer lengths in the timeline: ghost copies, cut edges, pingpong mirroring, once-hold continuation, offset.
4. Test suite for every "Darf nie passieren" rule (reducer and component tests).

**Acceptance:** "Wave front to back, then an explosion, then decaying noise" can be built. 4-bar steps show twice under an 8-bar motion. Every "Darf nie passieren" rule has a test.

### Phase 5 — Extensions

Gradient tool for steps (stored on the effect, baked into per-channel `stepValues` and re-baked when fixtures move), texture anchors `front` and `space`, `front: spot`, Pattern motion (order via `resolveRanks`, one Reassign action as the order picker), Sparkle and Strobe.

**Acceptance:** A gradient can be dragged on the canvas and is revealed by a motion.

**Engine + data (implemented):** packet 0x17 v2 (ABI 3: segment `width`, pattern `rank_count`, texture `area`), `front: spot` for travel and rotate (orbiting spot), pattern motion (cyclic over folded ranks), Sparkle, Strobe, anchors `front` and `space` (`engine.md`, `binary-protocol.md`). TS: `effects/gradient.ts` + `gradient-bake.ts` (bake in the engine store next to `applyEffectCycles`), `effects/pattern.ts` (`patternNumbers`, `sidebarPatternGroups`, pattern edits). Pattern order ids changed from `spatial | group | index | random` to `drawn | patch | groups | random`; the default pattern is drawn, every 2nd. UI follows.

**Canvas (implemented, `app/components/engine/canvas-tools/`):** toolbar TB-A (`tool-defs.ts`, 179 px; Gradient, Pattern, one-shot Noise/Sparkle/Strobe via `use-canvas-effect-actions.ts`). Editor store: `selectedGradientStop` / `setGradientStop` (reset on every selection change and a new fixture selection) and the Reassign session (`reassign`, `startReassign`, `assignRank`, `finishReassign`, `cancelReassign`; canvas Enter/Esc end it through the panel's `useEffectPanelActions().finishReassign()`). Gradient: `GradientGlyph.vue` + `gradient-overlay.ts` (6 px ribbon at 60 %, end handles in stop color, middle dots, yellow ring); the Gradient tool takes the press in the Steps tab (`overlayCapturesPointer`) so the fixture selection never changes; creating a gradient and deleting the last-but-one stop go through `app/composables/effects/use-baked-effect-edit.ts` (one `CompositeCommand` of SetEffect + channel snapshot after the bake), line/stop drags are previews + one SetEffect. Pattern: dashed glyph (`glyph-geometry.ts`), numbers from `patternNumbers` (`pattern-overlay.ts`, only near the line from 40 fixtures), Reassign clicks via the canvas hit test (`FixtureEditor` prop `hitTestFixture`), hint pill under the toolbar. Spot width (FR-C): `spot-width.ts` (rig = padded fixture bounding box; rotate: handle on the start ray, a new spot gets an orbit radius of half the reach to the rig corners). Areas (AR-A): `AreaGlyph.vue` + `area-overlay.ts`. New expands cap their radius to the canvas left of the panel (`maxVisibleRadiusPx`). The overlay draws the drag preview locally, so glyphs follow handle drags live.

**Panel (implemented):** Steps S-B — `effect-panel/GradientGroup.vue` + `GradientStopBar.vue` + `use-step-gradient.ts` replace the step's channel controls while the edited step is a gradient (`CategoryEffectsManager.showsChannels`); stop add / move / color are one `SetEffect` each, "Make solid" and deleting down to one stop go through `useBakedEffectEdit` (SetEffect + channel snapshot); chips and timeline blocks show `gradientCss`. Step insert/delete shift gradients in the same undo step (`useTimelineSteps(…, effect).commit(description, patch, effectEdit)`). Motion PT-A — Pattern kind, `PatternOrderGroup.vue` (Reassign ⇄ Done via the store session, `useEffectPanelActions().finishReassign` commits the ranks as drawn order; Every), Order source under More (Random again reshuffles). Texture X-A / A-A — kind-specific groups from `texture-options.ts` (Sparkle Density/Decay, Strobe Rate in beats or Hz + Flash, Scatter under More), Anchor under More (`setTextureAnchor` creates the area), More opens by itself when a value inside differs (`moreDiffers`); a texture layer switching unit resets strobe rates (`setLayerTiming`). QA: a first texture adopts the longest layer length (`adoptLongestLength` in `addTexture`); the length combobox puts the unit right after the number.

## 6. Parked

- Agents: `effects.*` operations, `observe` on effects, the effect-authoring skill, `evals/effects`, MCP docs (D3).
- Content plugins as textures (AssemblyScript), and whether `TYPE_MODIFIERS_BIN` and the plugin runtime stay at all.
- A movement tab with 3D tools for pan/tilt (D7).
- Live mappings to element params (`apply-mapping.ts`), the version-history effect preview (`VersionEffectPreview.vue`).

## 7. Resolved questions

| Question | Answer |
|---|---|
| Maximum length | None; timing as today plus a typed number (D5) |
| Steps on the channels (§2.1) | Accepted |
| Time units | Beat and time mode stay as today, `infinite` goes (D5); mixed units run separately |
| Auto-open | Rules 18–22 with a session-only "manually closed" flag (D8); persisting it is left out until it bothers |
| Toolbar | Tab tools while a category is open, alignment tools otherwise |
| Playhead with mixed units | Follows the active tab's layer (§4.4); final look in Phase 3 |
