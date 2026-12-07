# UI & History

## Fixture Editor and Workspace

`FixtureEditor.vue` is the main 2D canvas for arranging fixtures in world space.

- Renders each fixture as a glowing colored circle; color derived from `fixture.resolveColor(dmxBuffer)`.
- Supports drag-and-drop to update `fixture.fixturePosition`.
- Positions are normalized (0–1), making them resolution-independent.
- Updated positions are immediately encoded into the next `layoutPacket` rebuild (via the `watch(flatFixtures)` watcher in engine-store).
- **Modifier overlays removed**: the modifier canvas overlays (distribution handle, order tool, rank badges, palette stops, canvas-hint handles, field preview) were removed with the modifier UI in Phase 1 of the effect editor (plan D2). Modifiers stay an engine concept (plugin runtime, `effectEngine.modifiers`, operations); the pure canvas-hint geometry (`canvas-hints/canvas-hint-geometry.ts`) is kept for reuse.
- **Swap handles (Figma-style)**: with ≥2 fixtures selected (groups count via their members, max 400), an SVG overlay draws a small grey dot at each selected fixture's visual center. Dragging a dot drags that fixture with the pointer. Every fixture's pre-drag footprint is frozen at drag start as its hover zone (`pointInFootprint`, +4 px). Hovering another fixture's zone moves that fixture into the dragged fixture's original place and shows a ghost outline (`fixtureFootprint`) of the dragged fixture where the partner stood. Leaving the zone sends the partner back. Releasing on a partner snaps into the ghost; both changes are one `MoveFixtureCommand` (x/y only; z and rotation stay). Releasing elsewhere or leaving the viewport returns everything to the original positions. Code: `composables/use-swap-handles.ts` (pointer, live placement, ghost) and `utils/engine/swap-positions.ts` (pure math — kind fixtures swap by AABB center, not origin).

### 60 fps Rendering Optimizations

1. **O(1) camera panning** — All fixtures live in a single `.world-container`. Pan and zoom are applied to the container via `transform: translate3d(...) scale(...)`, not to individual fixtures.
2. **GPU-accelerated positioning** — Individual fixture nodes use `transform: translate3d(...)` instead of `left`/`top`, keeping layout out of the critical path.
3. **Reactivity detachment** — The canvas draw loop does not use `watchEffect`. It relies on manual shallow watchers on `camera` and `engine.dmxBuffer` to trigger redraws.
4. **Native clipping** — Off-screen fixtures are not conditionally rendered with `v-if`/`v-show`. The world container's `overflow: hidden` lets the browser clip them for free.

## History & Command Pattern

All user actions that mutate fixture data go through a `Command` pushed to `useHistory()`. This enables full Cmd+Z / Redo support.

### Command Examples

| Command | Triggered by |
|---------|-------------|
| `SetChannelValuesCommand` | Dragging a fader, editing a step value |
| `SetModifiersCommand` | Adding/removing an effect |
| `DeleteNodeCommand` | Deleting a fixture or group |
| `MoveNodeCommand` | Dragging a fixture in the editor |
| `MoveNodesCommand` | Drag & drop of fixtures/groups in the sidebar tree (reparent / reorder) |
| `AddLinksCommand` | Alt+drop of fixtures onto a group: links them without moving (linked membership) |
| `RemoveLinkCommand` | "Remove from Group" on a sidebar link row |
| `MakePrimaryCommand` | "Make Primary Group" on a link row: swaps the fixture node and the link |

### Scaling rules for commands (1M channels / ~333k fixtures)

Commands and gesture handlers must stay linear in the size of the edit:

- Resolve ids through one index per operation (`~/utils/engine/id-index.ts`:
  `indexById` = first match like `find`, `indexPositions` = like `indexOf`,
  `createIdLookup` = plain `find` for a handful of lookups). Never `find`
  over all fixtures per snapshot / changed channel.
- UI, gesture and live-op code that looks up fixtures of the store's live
  list uses the engine store's index (`getFixtureById`, `fixtureIndexOf`,
  `usedUniverseSet`) through `~/utils/engine/live-fixture-lookup.ts`
  (`createFixtureListLookup`, `createLiveIdLookup`, `liveFixtureByStringId`
  for `String(id)` matches): the store index when the list IS the live
  `flatFixtures`, the plain scan / per-call index otherwise (replay
  contexts, snapshots, tests). Commands keep `id-index.ts` (their list is
  the replay context's). Sidebar shift-range selection reads a cached
  visible-row index (`visible-row-order.ts`, rebuilt per tree change /
  `groupExpandVersion`).
- Edit sibling lists in bulk (`~/utils/engine/scene-tree-batch.ts`:
  `positionsInContainers`, `removeFromContainers`, `insertAscending`) and
  links via `FixtureGroup.addLinks` / `removeLinks` / `insertLinksAt` /
  `removeChildren`, `nonMembers`, `indexNodesById`. They give the same end
  state as the per-node sequence and replay that sequence for odd inputs.
- Per-channel snapshot copies use `jsonRoundTrip` (`~/utils/json-clone.ts`),
  the JSON round trip without the string.
- Scaling tests (`*-scaling.test.ts`, `*-equivalence.test.ts`) keep the old
  per-item code as reference and assert time budgets from
  `linearBudgetMs` (`~/utils/engine/perf-test-helpers.ts`).

### SetChannelValuesCommand Flow

1. On `mousedown`: take a deep snapshot of the affected channel's `ChaserConfig`.
2. User interacts freely with the live object.
3. On `mouseup`: take a post-change snapshot.
4. If different: push `SetChannelValuesCommand` to history.

This avoids recording every intermediate drag position — only the before/after states are stored.

### Undo/Redo & Engine Sync

When history undoes/redoes a `SetModifiersCommand`, the effects array may be replaced entirely. The engine-store watches `history.version` and re-syncs `activeEffects` if needed:

```typescript
watch(() => history.version.value, () => {
    triggerRef(sceneNodes)
    if (engine.effects !== activeEffects.value) {
        activeEffects.value.splice(0, activeEffects.value.length, ...engine.effects)
        engine.effects = activeEffects.value
    }
})
```

## Modifier UI (removed)

Phase 1 of the effect editor (plan D2, [effect-editor-implementation-plan.md](effect-editor-implementation-plan.md)) removed the modifier UI: `ChaserModifiersList`, `modifier-card/`, `ModifierGenericFields`, the `distribution/` section and overlays, `ModifierCanvasHandles`, `use-chaser-modifiers.ts`, the pinned-modifiers and distribution-tool stores, and the modifier-only plugin-host pieces (`RecipeBar`, `RecipeThumb`, `EndlessStrip`, `ModifierPreview`, `ModifierFieldOverlay`, `NewModifierDialog`, `PluginLibraryDialog`, `DesignPrinciplesDialog`, `PluginIframePanel`, `use-plugin-draft`). The `modifiers:*` extension slots are gone with it. `ParamForm` / `ParamFormGroups` stay (fixture kinds). Engine modifiers remain.

## Effect panel (Steps · Motion · Texture)

`CategoryEffectsManager.vue` is the effect section of the properties panel (approved UX 1A, plan §4.5): the mode switch Steps | Motion | Texture at the very top (counter from two elements), then one tab component from `app/components/engine/effect-panel/`:

- `StepsTab` — TIMING (`LayerTimingRow`: Step Length | Fade Length, offset | playback; only from two steps), step chips with color swatches; the channel faders follow below as before. Steps live on the chasers (`use-chaser-steps.ts`; deleting a step goes through the timeline's `use-timeline-steps.ts`).
- `MotionTab` (2B) — TIMING, segment chips ("+" arms the Arrow tool), SEGMENT (kind, Strength), ENVELOPE (`EnvelopeEditor`: preset + repeat, four draggable points), More (Easing).
- `TextureTab` (3B) — TIMING, texture chips ("+" adds Noise over the whole section), NOISE preset, STRENGTH (`StrengthCurveEditor`), SHAPE, More (Coherence, Sync).
- Empty layers show `EmptyLayerState` (E-B: "Draw Arrow" / "Add Noise").

`LayerTimingRow` builds on `SpeedControl.vue` (mode toggle + length combobox: type "32" / "1/4" or pick). Every edit goes through `useActiveEffect()` (`app/composables/effects/use-active-effect.ts`): `update` = one undo step (split/create on the first edit included), `preview` → `commitPreview` / `cancelPreview` for drags. Tab, selection and tools live in `effect-editor-store`; `FixturePropertiesSidebar` mirrors its category and fixtures into the store (`setPanelContext`) and installs `useActiveEffectSync()`, which opens/re-keys the shown effect and reports the element ids per layer (auto-open of the timeline, D8). Delete/Backspace inside the panel deletes the selected element (last step protected); hidden until Phase 5: Front, Anchor, Pattern, Sparkle, Strobe.

## Context Menu System

`GlobalContextMenu.vue` (mounted once in `app.vue`) renders the menu opened via `useGlobalContextMenu().openMenu(event, options, context?)`. The optional `context = { id, scopes }` names the menu for extensions (slot `context-menu/<id>:items`) and carries the opener's scopes, which the menu re-provides to contributed items (see [extensions.md](extensions.md)).

## Layout Primitives

Extensible UI is built from layout primitives in `app/components/primitives/` — `PmPanel`, `PmPanelSection`, `PmToolbar`, `PmMenuGroup`, `PmListItem`. Each takes a stable kebab-case `id`, renders its root as `as` (element or component, attributes fall through) and automatically places extension slots (`<path>:<position>`). Use them for any new panel, section, toolbar, menu or list row so extensions can contribute without extra wiring; see [extensions.md](extensions.md#slots) for positions, manual placement and the current slot ids.

Domain inputs (faders, number fields, color/XY inputs, tap tempo, trigger buttons, …) are rendered through `<Replaceable name="pm.*">` — never import `app/components/pm/*` directly.

## Sidebar

`FixtureSidebar.vue` provides a navigable tree of all fixtures and groups with:

- **Fixture tree tab** — Hierarchical view with selection sync to the canvas editor. Hovering a fixture in the 2D canvas highlights its row (`canvas-hover-store.ts`), also inside a selected group, and scrolls it into view.
- **Drag & drop** — Rows are draggable (native HTML5 DnD). Dragging a selected row drags the whole top-level selection. In the tree, the top/bottom edge of a row inserts before/after it (a line marks the spot), the middle of a group moves into it (appended, group opens), and the empty space below the tree moves to the end of the scene root. The 2D canvas is a second drop surface: every fixture of a group is a drop zone for that group (innermost group; appended). While dragging, all fixtures of the group the drop would land in are outlined in the canvas, and the group (row + children) is tinted in the list. Groups can't be dropped into themselves. Near the tree's top/bottom edge the list auto-scrolls while dragging — slow at the start of the 48 px edge zone, faster the further the pointer goes past the edge (`composables/use-drag-autoscroll.ts`). State: `stores/scene-drag-store.ts` (configured by `FixtureSidebar`); pure helpers (`resolveMove`, drop position, no-op detection) in `composables/use-scene-tree-dnd.ts`; canvas side in `composables/use-canvas-scene-drop.ts`. A drop runs one `MoveNodesCommand` (`commands/move-nodes-command.ts`, persisted as `MoveNodes`, rebase adapter in `sync/merge/adapters/scene.ts`).
- **Highlight (identify)** — Context menu of a tree row or the canvas selection: "Highlight (Blink White)" / "Stop Highlight" toggles the fixtures blinking full white at 2 Hz. Not a history command and not persisted: `engine-store` keeps the highlighted ids and sends their `highlight-overlay.ts` slots as packet 0x1A; the engine blinks them on its final output after the Simple Desk overrides (ADR 0005 D1), so effects can't mask it (needed for RGB-only fixtures, which have no dimmer). Cleared by "Clear all" and on project load.
- **Preset/programmer tab** — Active preset management.
- **Selection info** — Average X/Y position for multi-selections; full channel details (address, type, manufacturer, model) for single selections. When it grows after a click (height depends on the fixture type), the tree scrolls along so the clicked row stays visible (`composables/use-keep-row-visible.ts`: ResizeObserver on the tree's scroll container; only on shrink and only if the row was visible before).
