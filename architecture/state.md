# State Management & Reactivity

## Pinia Stores

### engine-store.ts

The single source of truth for the workspace. Owns:

- **`sceneNodes`** (`shallowRef<SceneNode[]>`) — The fixture/group tree
- **`flatFixtures`** (`computed`) — All fixtures flattened, used by watchers and the render loop
- **`effects`** (`shallowRef<Effect[]>`) — Motion + texture of each effect (effect-editor plan §2.1). Replaced immutably through `setEffects` (no history), which rewrites the chasers' common `cycle` (`applyEffectCycles`) and rebuilds the effects packet (0x17, `buildEffectsBin`, `effectLayersRevision`, dispatched in a microtask via `engine.syncEffects`, see [engine.md](engine.md#engine-storets--packets-and-dispatch); also rebuilt on every fixture/layout flush). User edits go through `SetEffectCommand` (snapshot `{ effectId, before, after }`, null = create/delete; split/create flows from `effect-identity.ts` run as one `CompositeCommand` via `commitEffectChanges`). Drags preview with `previewEffect` and commit one `SetEffect` on release. Saved in `ProjectSnapshot.effects`; synced by the `SetEffect` merge adapter (list keyed by id).
- **`modifiers`** (`ref<ModifierInstance[]>`) — Legacy modifier list (plan D2): still rendered by the engine, always `[]` after a load (D10)
- **`globalBases`** (`ref<Record<string, number>>`) — Default channel values (DIMMER=255, RGB=0, etc.)
- **`selectedIds`** (`shallowRef<Set>`) — Currently selected fixture/group IDs
- **`engine`** (`markRaw(EffectEngine)`) — The WASM wrapper, entirely outside Vue's tracking

Also holds the binary packet cache (`layoutPacket`, `channelsPacket`, `effectsPacket`) and revision counters (`layoutRevision`, `channelsRevision`, `effectsRevision`). See [Engine & Render Loop](engine.md) for details.

### Project persistence (local-first, ADR 0004)

`engine-store.ts` only wires its state into the sync layer (`app/utils/sync/`):

- **Engine init** (`initEngine`): idempotent, returns one shared promise (called by `app.vue` and `layouts/project.vue`). It waits for the WASM worker (`engine.ready`), then installs watchers, plugin hooks, the frame consumer and the microtask packet dispatch (ADR 0005 D8; no rAF loop). It never seeds or replaces project state (the old 20-fixture demo grid is gone); `loadProject` awaits it (bounded, 15 s) before applying a project.
- **Open** (`loadProject`): the local working snapshot (IndexedDB `ProjectStore`) is applied first — the project opens offline — plus outbox rows written after it. Without a local copy the project is downloaded once (`load-project` + `pull-changes`); offline that shows *Not available offline*. Local-only projects never call the server.
- **Live-state port** (`engine-state-port.ts`): `capture` = `serializeProject`, `apply` = `applyProjectSnapshot`, `replay` = command registry, then live-op registry. The sync engine computes base / rebased / working states only through it.
- **Persist path**: history commands and persistent live-ops → persist queue → outbox row (durable) → SyncEngine push. `markEngineDirty` also schedules the debounced working-snapshot write.
- **Safety gate**: nothing is persisted for a project before its state is applied. `closeSession` calls `setPersistProjectId(null)` (the persist queue drops entries while no project is applied) and disarms the server-snapshot autosave; `loadProject` re-opens the gate only after the apply, right before the session (writer, sync engine, autosave) starts. A closed session's `doSaveSnapshot` is a no-op.
- Details: [offline/wp-sync.md](offline/wp-sync.md).

### connections-store.ts

Registry of active connectors. The engine store's preview consumer feeds the legacy path once per preview (ADR 0005 D3), skipping connectors whose output sink the engine host runs (`OutputRouter.running()`):

- **`sendFrame(dmxBuffer, skip)`** — Calls `connector.sendFrame()` per mapped universe on connected connectors (DMX-output connectors)
- **`notifyEngineState(state, skip)`** — Calls `connector.onEngineState()` on connected connectors (connectors without DMX outputs, e.g. the ESP-NOW bridge)

## Reactivity Strategy (Data-Oriented Design)

Pixelmapper processes hundreds of DMX calculations per frame. Deep Vue reactivity over 50+ fixtures with nested channels, step values, and config objects would create massive dependency graphs rebuilt 60 times per second.

The solution is strict Data-Oriented Design:

1. **`engine` is `markRaw()`** — The `EffectEngine` and its typed array buffers exist entirely outside Vue's observation. Math runs in contiguous WASM memory.

2. **`sceneNodes` is `shallowRef`** — Fixtures are plain JS objects. Adding or removing a fixture triggers the array reference. Modifying a deep property (e.g. `channel.chaserConfig.stepValues[0]`) does **not** trigger Vue observers — which is intentional.

3. **Explicit packet watchers** — Instead of watching deeply nested fixture state for the engine, dedicated `watch` calls in `engine-store.ts` rebuild binary packets and increment revision counters:
   ```typescript
   watch(flatFixtures, () => {
       layoutPacket   = buildLayoutBin(flatFixtures.value)
       channelsPacket = buildChannelsBin(flatFixtures.value)
       layoutRevision.value++
       channelsRevision.value++
   }, { deep: true, immediate: true })
   ```
   These are the only deep watchers — they run once on change, not 60× per second.

4. **globalBases ordering** — A `watchEffect` bakes global base values into `channel.chaserConfig.stepValues[0]` before the channels packet is read. A separate `watch(globalBases)` then explicitly invalidates `channelsPacket` to guarantee rebuild order after the watchEffect runs.

## The History Ticker

Because fixtures are plain objects inside a `shallowRef`, Vue components can't observe deep property changes natively. The History Ticker solves this:

- `useHistory()` exposes a reactive `version` ref.
- Every user action that mutates fixture data (dragging a fader, checking a checkbox, undo/redo) is wrapped in a `Command`.
- When a command executes, `version.value++` is triggered.
- UI components that need to reflect deep changes (e.g. preset "unsaved" dot, properties panel) read `history.version.value` inside their `computed` callbacks.

This forces re-evaluation precisely when the user acts, bypassing the need for deep proxies entirely.

```typescript
// UI component example
const currentChannelValue = computed(() => {
    history.version.value  // explicit dependency — re-runs on any command
    return selectedFixture.channels[0].chaserConfig.stepValues[0]
})
```

## Preset System

Presets store a snapshot of channel states (with the chaser timing `stepLengths` / `playback` / `cycle`) and of effects (`PresetCategory.effect`, motion + texture) for specific fixtures:

- **Selective application**: Each preset stores `fixtureIds` indicating which fixtures it covers. Loading a preset does not affect fixtures not listed in it.
- **Diffing**: The engine compares live programmer state against a preset's snapshot (filtered by `fixtureIds`) to detect unsaved changes. Editing a non-preset fixture doesn't mark the preset as modified. The workspace indicator uses `hasCategoryChanges` (`preset-diff.ts`): the same answer as `extractCategories(...).length > 0`, but without snapshots or row labels and stopping at the first difference; row labels share one group-membership index per diff (`createFixtureSetIndex`).
- **Save / delete / overwrite** go through the command system (`preset-commands.ts`), so they are fully undoable.
- **Effect ids**: applying a preset re-adds each effect snapshot with its saved id (a fresh one only when that id is already live), so re-applying keeps ids stable and the diff matches.
- **Modifier ids** (legacy, pinned modifiers only): applying a preset recreates its modifier snapshots with their saved ids (so the diff matches them), except when an id is already live (a surviving instance outside the preset, or the same id in two categories of a resolved preset): then the copy gets a fresh id (`reconstructEffect(snap, takenIds)` in `preset-apply.ts`). Pinned modifiers and card splits always get fresh ids. Two live instances must never share an id; `deserializeProject` repairs older projects in place (`dedupeModifierIds`: the first occurrence keeps its id, so live widget mappings stay on it).

### Active preset — single source of truth

`engineStore.selectedPresetId` (`ref<string | null>`) is **the** answer to "which preset is currently running". Both the design view (`PresetsSidebar`) and the live view (buttons, controller twins, section members) read it; whoever changes it must change it through one path.

That path is **`setActivePreset(presetId, opts?)`** in `app/components/engine/composables/preset-activation.ts`. Every entry point funnels through it:

- `PresetsSidebar` — `togglePresetApply` / category click
- `LiveButtonWidget`, `LiveControllerTwinWidget` — preset-mapped buttons
- `use-section-binding.ts` — section members (`sectionPress`)
- the `preset.set` live op — remote activations

`setActivePreset` does three things:

1. **`applyActivePreset(ctx, presetId)`** — the pure core transition: stop the previously-active preset (resetting its channels/effects), apply the target preset, set `selectedPresetId`. Works against either the engine store or a project-load `ReplayContext`.
2. **Broadcast** — dispatches the `preset.set` live op (unless the change *came from* a remote op — see `isApplyingRemote()`).
3. **Persist** — `persistChange('SetActivePreset', …)` writes a `SetActivePreset` row to the change tail.

### Persistence across reload

Preset activation is **persisted but not undoable** — it must survive a reload and reach collaborators, but `Ctrl+Z` should not toggle presets.

- `selectedPresetId` is part of `ProjectSnapshot` (`serialize.ts`), restored by `applyProjectSnapshot`.
- Activations *after* the last snapshot are replayed from the tail via the `SetActivePreset` command (`preset-commands.ts`), whose `execute()` re-runs `applyActivePreset` so the restored fixture state matches the restored `selectedPresetId`. It is registered with `registerCommand` for replay but pushed via `persistChange()` — i.e. it bypasses the undo stack. See [Live Collaboration → Preset Activation](live-collaboration.md) for the broadcast + persist flow.

## Effect editor state (`effect-editor-store.ts`)

Session-only UI state of the effect panel (not persisted, no undo — rule 30), a Pinia wrapper around the pure reducer `app/utils/effects/editor-state.ts`: shown effect, active tab (steps / motion / texture), the single selection `{ layer, id } | null` (Grundgesetz: a selection is always on the active tab's layer), remembered selection and tool per tab (a tool falls back to Select after creating an element), timeline open, and `manuallyClosed` per effect (D8: auto-open when a layer grows 1→2 or on opening/switching to a layer with ≥ 2 elements, unless the user closed it for that effect; never auto-close). Callers report the element ids per layer (`elementsChanged`; steps = indices from the chaser `stepsCount`).
