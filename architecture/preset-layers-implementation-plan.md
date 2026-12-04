# Presets and Layers — Implementation Plan

Status: **implemented in the working tree, not committed, not yet tried in the running app** (2026-12-04: layers editable like presets, layer variants, multi-category layers; 2026-12-03: branch `feat/effect-editor`; Vitest tests only). Phases 1–5 are done; what differs from this plan is in §12. Overview in [architecture.md › Presets, Variants & Groups](../architecture.md#presets-variants--groups). UX source: [effect-editor-wireframes/ux-review-preset-layers.html](effect-editor-wireframes/ux-review-preset-layers.html) (clickable prototype of the panel).

Builds on the effect editor ([effect-editor-implementation-plan.md](effect-editor-implementation-plan.md)): an `Effect` is already one layer (`steps` | `motion` | `texture`) of one channel category on a fixture set.

## 1. Decisions

| # | Decision | Consequence |
|---|---|---|
| L1 | **A preset stores everything you see**: the fixtures and what runs on them. It stays the default and the first thing a user meets. | "Save Preset" is unchanged. Existing presets need no migration. |
| L2 | **A layer stores only the what**: the values, the motion or the texture of one channel category. It knows no fixtures. | A layer needs a target when it is applied. Its content must be stored fixture-independent (§2.2). |
| L3 | **One entity.** A layer is a `Preset` with `layer` set. | Variants, rename, color, sync, undo and live buttons work for layers without a second code path. |
| L4 | **Target rule** when a layer is applied: the selection if it holds a fixture with the layer's category, else the fixtures of the active preset (same condition), else every fixture that has the layer's category. | The active state is a list of assignments (layer + fixtures), not one layer per kind. |
| L5 | **A fixture has at most one source per (category, layer).** Assigning a layer to fixtures takes them out of whatever supplied that slot before. | Same rule as for effects today (`effectSlotKey`). |
| L6 | **A layer replaces only its slot.** A motion layer leaves values and texture of the same fixtures alone. | The claim granularity changes from category to (category, layer) (§3.1). |
| L7 | **Values in a layer are uniform**: one value set per step for all target fixtures, or a spatial gradient. Per-fixture differences belong in a preset. | Saving a values layer is refused while the values differ between the source fixtures (§4.2). |
| L8 | **Panel**: the header of the presets panel becomes a switch `Presets \| Layers`. "Unsaved changes" stays above both. The Layers side has one section per layer kind with a `+` in its header. | The Reset button leaves the presets header (which button takes over is open, §9). |
| L9 | **Nothing is created implicitly.** A layer exists only after `+`. Saving a preset never creates layers. | Slots that only live in a preset are shown in the expanded preset, not on the Layers side. |
| L10 | **UI label "Values" instead of "Steps".** The key `'steps'` in `EffectLayer`, persisted projects, sync payloads and the binary protocol stays. | Label change only. |
| L11 | **Live selection buttons**: a button can select a fixture or a group, with the same target model as the dimmer faders (`group:<id>` / `fixture:<id>`). | Layer buttons then follow the target rule L4 on the live page. |

## 2. Target model

### 2.1 Preset

```ts
interface Preset {
  // … today's fields
  /** Absent = preset (everything). Set = layer preset: `content` holds the data, `categories` is empty. */
  layer?: EffectLayer;
  /** Layer presets only. */
  content?: LayerContent;
}

interface PresetCategory {
  // … today's fields
  /**
   * Phase 3: id of the layer preset this row takes its content from. The row
   * keeps `fixtureIds`; `channels` is empty and `effect` unset. Resolved by
   * `materializeLayer` when the preset is resolved.
   */
  source?: string;
}
```

A variant of a layer preset uses `basePresetId` like any preset and stores `contentPatch` (a JSON merge patch over the base's resolved `content`) instead of `content` (§12).

### 2.2 Layer content (fixture-independent)

```ts
// Current model (2026-12-04): one kind, one part per channel category.
type LayerContent =
  | { layer: 'steps'; parts: { category: PresetCategoryType; values: LayerValues }[] }
  | { layer: 'motion' | 'texture'; parts: { category: PresetCategoryType; effect: Effect }[] };
// The first version had one category per layer ({ layer, category, values | effect });
// that shape is still read (normalized to one part), never written.

/** Steps of one category by channel type. */
interface LayerValues {
  /** One entry per step: channel type → 0–255 (same shape as `StopValues` of step gradients). */
  steps: StopValues[];
  /** Chaser timing shared by all channels of the category (`ChannelChaserConfig` without `stepValues`). */
  chaser: Omit<ChannelChaserConfig, 'stepValues'>;
  /** Step gradients, in frame coordinates, without `fixtureIds`. */
  gradients?: Omit<StepGradient, 'fixtureIds'>[];
}
```

**Frame coordinates.** Motion segments, texture areas and gradients are stored relative to the bounding box of the fixtures they were built on (the *frame*, per view face), not in world coordinates. `(0,0)`–`(1,1)` is the frame. Applying maps them onto the bounding box of the target fixtures. Affected fields: `origin`, `target`, `radius`, `width`, `pattern.line`, `pattern.cell`, `Texture.area`, `StepGradient.from/to`.

To settle in phase 1:
- Lengths (`radius`, `width`, `cell`) under a non-uniform frame: scale by the longer side of the frame.
- Degenerate frames (one fixture, all fixtures in a line): pad the frame to a minimum size.

**What a layer drops on save.** `MotionPattern.ranks` (explicit Reassign ranks are keyed by fixture id or head key). The order then comes from the drawn line or the patch order of the target.

### 2.3 Active state

```ts
/** One layer on a set of fixtures. */
interface LayerAssignment {
  presetId: string;
  fixtureIds: (string | number)[];
}
```

The engine store gets `activeLayers: LayerAssignment[]` next to `selectedPresetId`. Invariant (L5): a fixture appears in at most one assignment per (category, layer). Adding an assignment removes its fixtures from older assignments of the same slot; empty assignments are dropped.

## 3. Resolving and applying

### 3.1 The composite preset

Activation stays what it is today: stop the previous resolved preset, apply the next one (`applyActivePreset`). New is what gets resolved:

```
resolveActive(preset, assignments, allPresets, fixtures) → Preset
```

1. Resolve the active preset as today (`resolvePreset`, variants over base). From phase 3 on, rows with `source` are materialized first.
2. For every assignment, `materializeLayer(layer, fixtures)` produces ordinary rows: channel rows with `PresetChannelSnapshot`s per fixture, or one effect row with world coordinates.
3. Merge per slot `(fixture, category, layer)`: the assignment replaces the whole slot of the preset. For `steps` that is every channel of the category on that fixture plus its gradients, not only the channels the layer names.

The result is a plain `Preset`. `applyPreset`, `stopPreset`, the flash stack, overwrites and "Stop all" keep working on one preset.

One change in `preset-effects.ts`: `claimedFixtures` claims per (category, layer) instead of per category, so a composite that only carries a motion slot for a fixture does not release its texture. A row without layer information (today's presets) keeps claiming all layers of its category.

Unsaved changes: `extractCategories(fixtures, effects, composite)`. The list is then correct without further work, including "motion edited after it came from a layer".

### 3.2 Materializing a layer

- **Values**: for each target fixture and each channel of the layer's category, look up the channel type in `LayerValues.steps`. Named types get the step values and the shared chaser timing. Types the layer does not name are reset to default. Fixtures without any channel of the category are skipped.
- **No color-system conversion in the first version.** A layer saved from RGB fixtures writes RED, GREEN, BLUE. A fixture with an extra WHITE channel gets WHITE at default; a CMY or color-wheel fixture is not colored. `preset-recolor.ts` only handles RGB today, so conversion is a later step (§8).
- **Motion / texture**: clone the effect, map frame coordinates to the target's bounding box, set `fixtureIds`.
- **Effect ids**: materialized effects need stable ids so re-applying does not churn the effect list. Proposal: derive from layer id and slot. To check against `effect-identity.ts`.

### 3.3 Activation

`setActivePreset` stays the entry point for presets. New entry point for layers:

```
setLayerAssignment(presetId, targetFixtureIds | null)   // null = remove
```

Both end in one transition: stop previous composite, apply next composite, one effect-list write, one canvas sync. Activating a preset clears assignments in the slots the preset fills (the Ableton scene rule); assignments in slots the preset leaves empty stay.

## 4. Saving

### 4.1 Preset

Unchanged in phases 1–2: `extractCategories(fixtures, effects, null)` captures the full state, so active layers are stored inline. From phase 3, slots that are unchanged from an assignment are written as `source` rows.

"Save selection (n)" is the existing "Save selection as preset" action moved into the panel; shown only while fixtures are selected.

### 4.2 Layer (`+`)

Input: the unsaved rows of one (category, layer), restricted to the selection if there is one.

```
abstractLayer(rows, fixtures) → LayerContent | { error }
```

- Values: read step values per channel type from the source fixtures. If two fixtures disagree on a type, return an error; the `+` is disabled with the reason as tooltip (L7).
- Motion / texture: convert world coordinates to frame coordinates, drop `pattern.ranks`.

The `+` of a section is enabled only when unsaved rows of that layer exist. With several categories unsaved (color and dimmer), it creates one layer per category. After saving, the new layer is assigned to the source fixtures, so the unsaved rows disappear and the layer shows as active.

Naming (rule O4 of the UX review): from content, e.g. color names for values, the kind for motion and texture; a number is appended on collision.

## 5. Panel (design mode)

`PresetsSidebar.vue` (823 lines) is split while it is touched: programmer list, preset list, layers list, save bar.

- Header switch `Presets | Layers`; a dot on `Layers` while assignments exist and the Presets side is shown.
- Presets side: today's list filtered to `!preset.layer`. Trailing icons show which layers a preset contains.
- Layers side: sections Values, Motion, Texture; `+` in the header; leading swatch or icon per entry; click applies with the target rule (L4), click on an entry that is active on the whole target removes it.
- Effect panel tab label "Values".
- The Reset button is removed from the presets header.

## 6. Live

- **Select buttons** (L11): new action that adds/removes a fixture or group from the selection. Trigger modes as for other buttons (toggle, while pressed). A "clear selection" action.
- **Layer buttons**: the existing `preset` action with a layer preset id; activation routes to `setLayerAssignment` with the target rule.
- **Section source "layers"**: one row per kind and category, exactly one member lit, first slot "Preset" removes the assignments of that slot.
- **Step back** records `activeLayers`.
- **Flash** for layer presets: a temporary assignment on the flash stack.

Open: whether the live selection is per client (like the canvas selection today) or shared between clients and controller twins.

## 7. Sync and persistence

- `Preset.layer` / `content` / `PresetCategory.source` are additive JSON fields. The preset merge adapter (`utils/sync/merge/adapters/presets.ts`) must pass them through; to verify.
- New change `SetActiveLayers { assignments }` and live op `layers.set`, mirroring `SetActivePreset` / `preset.set`. Restored on project load next to `selectedPresetId`.
- Deleting a layer: materialize its content into every preset row that references it, then drop its assignments.
- Deleting a fixture: filtered out of assignments and source rows, as rows do today.

## 8. Phases

| Phase | Content | Result |
|---|---|---|
| 1 | Types (§2), `abstractLayer`, `materializeLayer`, frame mapping, per-slot claims. Pure functions with Vitest tests. | The model works without UI. |
| 2 | `activeLayers`, `resolveActive`, activation, target rule, unsaved changes against the composite, sync and persistence. Panel: switch, Layers side, `+`, dot, Values label, Reset removed. | The prototype is real in design mode. |
| 3 | `source` rows in presets, link icon, jump to the layer, usage count, delete with copy, "extract layer" from a preset. | Presets reference layers. |
| 4 | Swap menu in the expanded preset, change bar in the effect panel (update layer, save as variant, keep local). | Editing and swapping inside a preset. |
| 5 | Live: select buttons, layer section source, Step back, flash. | Combining on the live page. |

Later, not scheduled: color-system conversion for values (RGBW, CMY, color wheels), position values across fixture types.

Phases 1 and 2 ship together: a layer without the target rule and the composite cannot be applied meaningfully.

## 9. Open questions

Defaults taken (§10) are implemented; each can still be revisited after trying the app.

1. **One category per layer**: *replaced* (2026-12-04). A layer holds one part per category; the save icon of every kind (Values too, user decision) stores ONE layer with every running category of the kind (`utils/layers/save-groups.ts`). Accepted consequence: a values layer with a dimmer part overrides a running dimmer chase when applied.
2. **Which button replaces the Reset** in the presets header: the "Stop all functions" button of the properties tab bar; without a selection it also clears overrides and the active layers (`clearAllOverrides`). Settled.
3. **Live selection**: per client (`engineStore.selectedIds`, not broadcast, not persisted). Open whether controller twins of several clients should share it.
4. **Preset change with assignments active**: taken — assignments in the slots the new preset fills are cleared. Open: a "hold" per live row.
5. **Activating a layer with unsaved changes in the same slot**: taken — it overwrites them, like applying a preset. Open: ask first.
6. **Layer variants**: back (2026-12-04), working like preset variants and storing a patch (§12).

## 10. Contract for the parallel implementation

Shared types are in place: `app/utils/layers/types.ts` and the new fields in `app/utils/engine/preset-types.ts` (`Preset.layer`, `Preset.content`, `PresetCategory.source`, `PresetCategory.layer`). Change them only additively.

Defaults for the open questions of §9 (until decided otherwise; the first one is superseded, see §9.1): one category per layer; live selection is per client (the canvas selection `engineStore.selectedIds`); applying a layer overwrites unsaved values in its slot like applying a preset does; a preset change clears the assignments in the slots the preset fills. A variant of a layer preset stores its full `content` (no diff) in this version; `basePresetId` only groups it. (Later decisions: layer variants were first hidden in the UI, then brought back storing a merge patch, §12.)

### Work packages and file ownership

| Package | Owns | Exports others rely on |
|---|---|---|
| **A · Layer content** | `app/utils/layers/**` (except `types.ts`, additive only) | see below |
| **B · Stack, activation, persistence** | `app/components/engine/composables/preset-*.ts`, `use-presets.ts`, new `preset-stack.ts`, new `layer-activation.ts`, `app/components/engine/commands/preset-commands.ts`, `app/stores/engine-store.ts`, persistence + sync of the active layers, new `app/composables/live-ops/layer-ops.ts` | see below |
| **C · Panel** | `app/components/engine/PresetsSidebar.vue`, new `app/components/engine/presets/**`, effect panel tab label, workspace context-menu entry for "save selection" | — |
| **D · Live** | `app/utils/live/**`, `app/composables/live-ops/**` (except `layer-ops.ts`), live page components, `app/utils/operations/core/live*.ts` | — |

### A · `app/utils/layers/`

```ts
// slots.ts
isLayerPreset(p: Preset): boolean
layerSlotOf(p: Preset): LayerSlot | null
/** Adds the layer on `fixtureIds`; removes these fixtures from older assignments of the same slot (L5); drops empty ones. Pure. */
assignLayer(assignments: readonly LayerAssignment[], layer: Preset, fixtureIds: readonly LayerFixtureId[], allPresets: readonly Preset[]): LayerAssignment[]
/** Removes the layer from `fixtureIds` (all its fixtures when omitted). Pure. */
unassignLayer(assignments: readonly LayerAssignment[], presetId: string, fixtureIds?: readonly LayerFixtureId[]): LayerAssignment[]
/** Target rule L4: selection, else the fixtures of the active preset, else all; always filtered to fixtures that have the layer's category. */
resolveLayerTarget(args: { layer: Preset; selectedIds: ReadonlySet<LayerFixtureId>; activePreset: Preset | null; fixtures: readonly Fixture[] }): LayerFixtureId[]

// abstract.ts — programmer rows (as returned by extractCategories) → fixture-independent content
abstractLayer(args: { layer: EffectLayer; category: PresetCategoryType; rows: readonly PresetCategory[]; fixtures: readonly Fixture[] }): AbstractLayerResult

// materialize.ts — content → ordinary preset rows for the target fixtures; every row has `layer` set
materializeLayer(layer: Preset, fixtures: readonly Fixture[], fixtureIds: readonly LayerFixtureId[]): PresetCategory[]

// naming.ts
suggestLayerName(content: LayerContent, taken: readonly string[]): string
```

### B · stack and activation

```ts
// preset-stack.ts — memoized; with no assignments and no `source` rows it returns exactly what resolvePreset returns today
resolveActive(preset: Preset | null, assignments: readonly LayerAssignment[], allPresets: Preset[], fixtures: readonly Fixture[]): Preset | null

// engine-store.ts
activeLayers: ShallowRef<LayerAssignment[]>   // replaced, never mutated in place

// layer-activation.ts — same broadcast / persist behaviour as setActivePreset
setLayerAssignment(presetId: string, fixtureIds: readonly LayerFixtureId[] | null, opts?: SetActivePresetOptions): void
/** Applies with the target rule; removes the layer when it is already on the whole target. */
toggleLayer(presetId: string, opts?: SetActivePresetOptions): void
clearLayerSlot(slot: LayerSlot, fixtureIds?: readonly LayerFixtureId[], opts?: SetActivePresetOptions): void
/** Assignments that cover the given slot (for "which member is lit"). */
activeLayerIdsForSlot(slot: LayerSlot): string[]
```

`usePresets().getActivePresetResolved()` returns the composite, so unsaved changes compare against preset + layers.

### Performance rules (hard requirement)

- The per-frame path (engine, canvas, DMX) is not touched. No new work per frame.
- Preset activation (`applyActivePreset`, the `preset.*` perf marks) must not get measurably slower when no layers are active: keep a fast path that does exactly today's work.
- `resolveActive` and `materializeLayer` results are cached and only recomputed when the preset list, the assignments or the fixture layout change. Nothing is re-materialized inside a computed that runs on every channel write.
- `activeLayers` is a `shallowRef`; large objects are not made deeply reactive.

## 11. Wave 2 contract (links, editing inside a preset, gaps)

Wave 1 (packages A–D) and wave 2 (E, F) are in the tree; status in §12.

| Package | Owns |
|---|---|
| **E · Logic** | `app/components/engine/composables/**` (preset-*, layer-*, use-presets), `app/components/engine/commands/**`, `app/stores/engine-store.ts`, `app/utils/layers/**`, `app/composables/live-ops/**`, `app/utils/live/**` |
| **F · UI** | `app/components/engine/presets/**`, `app/components/engine/PresetsSidebar.vue`, `app/components/engine/effect-panel/**`, `CategoryEffectsManager.vue` |

### E exports (F codes against these)

```ts
// preset-layer-links.ts (pure)
/** Presets (not layers) with at least one row whose `source` is the layer. */
layerUsage(layerId: string, allPresets: readonly Preset[]): Preset[]
/** Map layerId → usage count, memoized on the presets array identity. */
layerUsageCounts(allPresets: Preset[]): Map<string, number>
/** New categories for `preset` with the slot of `fixtureIds` supplied by `layerId` (a `source` row); other rows keep their content. */
setSlotSource(preset: Preset, slot: LayerSlot, fixtureIds: readonly LayerFixtureId[], layerId: string, allPresets: Preset[], fixtures: readonly Fixture[]): PresetCategory[]
/** New categories with the slot of `fixtureIds` inlined (materialized copy, no `source`). */
detachSlot(preset: Preset, slot: LayerSlot, fixtureIds: readonly LayerFixtureId[], allPresets: Preset[], fixtures: readonly Fixture[]): PresetCategory[]
/** New categories with the slot of `fixtureIds` removed. */
clearSlot(preset: Preset, slot: LayerSlot, fixtureIds: readonly LayerFixtureId[], allPresets: Preset[], fixtures: readonly Fixture[]): PresetCategory[]
/** Rows of the resolved preset for one slot and fixture set, as input for `abstractLayer` ("extract layer"). */
slotRows(resolved: Preset, slot: LayerSlot, fixtureIds: readonly LayerFixtureId[]): PresetCategory[]

// layer-slot-state.ts (reads the store; cheap, memoized on composite identity)
/** Which layer supplies `slot` on `fixtureIds` in the active composite: the layer preset id when all of them get it from one layer (assignment or `source` row), else null. */
activeSlotSource(slot: LayerSlot, fixtureIds: readonly LayerFixtureId[]): string | null

// commands/layer-commands.ts
/** Undoable, serializable; replaces the `savedPresets` array so memoized composites refresh. */
class UpdateLayerContentCommand { constructor(presetId: string, before: LayerContent, after: LayerContent, /* same store accessors as the other preset commands */) }

// layer-activation.ts
/** Preset and layers in ONE transition (Step back restore, Stop all). */
setActiveState(presetId: string | null, assignments: readonly LayerAssignment[], opts?: SetActivePresetOptions): void
```

Changing a preset's rows goes through the existing `OverwritePresetCommand` (old categories → new categories).

## 12. Implemented / deviations / known limits

**Implemented** (waves 1 and 2, all phases 1–5): types and pure layer functions (`app/utils/layers/`), `activeLayers`, `resolveActive`, the shared transition (`preset-transition.ts`), activation (`layer-activation.ts`), per-slot claims, `source` rows with link, jump, usage count, slot menu (swap, detach, save as layer, remove), delete with copy, the change bar in the effect panel, the panel switch with sections and `+`, persistence and sync (`SetActiveLayers`, `layers.set`, snapshot field `activeLayers`, rebase adapter), live select buttons, layer buttons, layer flash, section source `layers`, Step back with layers. Also: step gradients round-trip through values layers (`extractCategories(…, { stepGradients: true })`, gradient-only `steps` effect rows, materialized rows carry the gradient baked in — `materialize-gradients.ts`); group ids in the selection are expanded by the target rule everywhere (`layer-target.ts`); `SaveLayerPreset` / `UpdateLayerContent` are registered for replay from the always-loaded `layer-commands.ts`; Step back restores preset + layers in one transition (`setActiveState`, `preset.set` may carry `assignments`); lasting changes while a live layer flash is held change its base (`layer-overlay.ts`).

**Wave 3 (2026-12-04): layers editable like presets, variants, multi-category**
- *Layer entry = preset entry*: accordion item with the same look; expanded, one row per part (category icon + label, swatch / value summary or element kinds, `presets/layer-content-rows.ts`) and the variants (`LayerVariantRow.vue`). A row click applies the layer if needed, selects its fixtures, opens the properties panel on the category / layer tab and selects the part's first element (`use-layer-focus.ts`; ids from `activeLayerLiveEffect` in `composables/layer-live-effect.ts`). Overwrite (same icon, title, conditions and shortcut `design.overwritePreset` as presets; `overwriteActiveLayer` in `composables/layer-overwrite.ts`, shared with the change bar's Update: `abstractSlotState` + `layerUpdateCommand` = `UpdateLayerContentCommand` + `withActiveSlotRefresh`). `values-differ` → warning toast with the category.
- *Layer variants*: `Preset.contentPatch` (JSON merge patch, `utils/layers/content-patch.ts`; per element id / per part category inside arrays), resolved by `utils/layers/resolve.ts` (memoized per presets array; every reader — composite, links, slot state, activation, target rule, delete, live, sync rebase, UI — goes through it). Create Variant / Save as variant / slot menu / live section list variants after their base. Deleting a base: variants stay orphaned and hidden (as preset variants); rows linking them are inlined and their assignments end.
- *Multi-category layers*: `LayerContent.parts`, `layerSlotsOf` / `fillsSlot`, per-slot L5 (`assignLayer`: an older layer sharing only some slots keeps its fixtures; later assignments win per slot in the composite), lit = supplies at least one slot (`suppliedLayerIds`). Old single-category content is normalized on read.
- *Save rule*: the save icon shows while the kind runs and is not supplied unchanged by a layer (unsaved rows, or own rows of the running preset in the memoized composite); a click saves from the full current state. When every part comes unchanged from the active preset, the preset is linked (`source` rows, one undo step) instead of assigning the layer; otherwise (also in the mixed case) the layer is assigned. Section headers have a fixed height.
- *Saving a preset with layers on top*: Overwrite / Create Variant of the active preset are offered while an assignment supplies a slot the preset does not link to that layer (`presetDiffersByLayers`, `composables/preset-absorb-layers.ts`); the save stores those slots as `source` rows (inline when edited) and ends the assignments the preset now supplies, as one undo step.

**Deviations from the plan**
- Reset (§5, §9.2): replaced by the "Stop all functions" button of the properties tab bar, which without a selection also runs `clearAllOverrides` (overrides, effects, active layers).
- Layer variants (§2.1, phase 4 "save as variant"): first hidden in the UI, now offered like preset variants; unlike the §10 default they store a merge patch, not the full content (legacy full-content variants still resolve to their own content).
- Activating a preset takes a fixture out of a multi-category layer when the preset fills any of the layer's slots there (the layer's other slots on that fixture end too).
- Save buttons (§4.1, §5): no bottom save bar. "Create Preset" stays where it always was (centered after the preset list, same button), "Save selection as preset (n)" sits next to it while fixtures are selected. The workspace context menu entry "Create Preset from Selection" stays (same code path).
- Layers side (§5): entries are expandable like presets (same box, rename field, active colour, overwrite, create variant, play / stop); section headers are plain text with count and the save icon in a fixed-height row; the kind's icon / colour swatch sits on each entry where a preset has its colour dot. Without any layer the side shows a "No Layers" guide below the sections.
- Change bar (phase 4): Update (only the edited category's part), Save as variant, Save as new layer, Discard. "Keep only in this preset" is not offered (the slot menu's Detach does that for a linked row).
- Saving a preset (§4.1) links a slot as a `source` row only when a whole assignment is unchanged (`linkUnchangedLayerSlots`); a slot edited on any of its fixtures stays inline. Candidates are the active assignments and the links of the active preset (`presets/link-candidates.ts`), so overwriting a base preset keeps its links; overwriting a variant stays a diff against its base (inline).
- Target rule (L4): a selection without any fixture of the layer's category gives an empty target (no fallback to the preset).
- Layer buttons (§6): a forever press toggles the layer on the target (`toggleLayer`); held / timed / toggled / flash presses go on the layer flash stack (broadcast, not persisted).
- Section source `layers` (§6): one section per slot (`LiveSection.layerSlot`, picker `LiveLayerSlotPicker.vue`), not one row per kind and category.
- Deleting a layer (§7): its assignments end without a transition; what is on the fixtures stays as unsaved changes.
- Deleting fixtures (§7): removed from `activeLayers` inside `DeleteNodesCommand`; preset rows (incl. `source` rows) keep the ids, which materializing ignores.
- A preset change persists only `SetActivePreset`; replay recomputes the cleared slots.

**Known limits**
- Not tried in the running app yet; no manual test of performance (§10 rules are met by design: fast path, memoized composite, memoized variant resolver).
- Element ids of a linked slot change when a preset is auto-linked on save (the materialized effect gets the layer-derived id); the output is otherwise identical.
- No color-system conversion for values (RGBW, CMY, color wheels) and no position values across fixture types (§8 "later").
- `SaveLayerPreset` / `UpdateLayerContent` have no rebase adapter (pass-through) and no label in the version activity.
- The Reset (`clearAllOverrides`) persists `SetActiveLayers` but does not broadcast `layers.set`.
- Step back records `activeLayers` as shown; while a live layer flash is held that includes the held layers, and restoring such a step makes them lasting (`captureLook` in `live-history.ts` would need `layerOverlay()?.base()`). Unverified in the app.

