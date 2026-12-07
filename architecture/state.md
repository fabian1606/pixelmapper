# State Management & Reactivity

## Pinia Stores

### engine-store.ts

The single source of truth for the workspace. Owns:

- **`sceneNodes`** (`shallowRef<SceneNode[]>`) — The fixture/group tree
- **`flatFixtures`** (`computed`) — All fixtures flattened, used by watchers and the render loop
- **`effects`** (`shallowRef<Effect[]>`) — Motion + texture of each effect (effect-editor plan §2.1). Replaced immutably through `setEffects` (no history), which re-bakes step gradients and rebuilds the effects packet (the chasers' common cycle travels in it and is derived per channel by the engine, packet 0x17 v9; the model's chasers carry no `cycle`) (0x17, `buildEffectsBin`, `effectLayersRevision`, dispatched in a microtask via `engine.syncEffects`, see [engine.md](engine.md#engine-storets--packets-and-dispatch); also rebuilt on every fixture/layout flush). User edits go through `SetEffectCommand` (snapshot `{ effectId, before, after }`, null = create/delete; split/create flows from `effect-identity.ts` run as one `CompositeCommand` via `commitEffectChanges`). Drags preview with `previewEffect` and commit one `SetEffect` on release. Saved in `ProjectSnapshot.effects`; synced by the `SetEffect` merge adapter (list keyed by id).
- **`modifiers`** (`ref<ModifierInstance[]>`) — Legacy modifier list (plan D2): still rendered by the engine, always `[]` after a load (D10)
- **`globalBases`** (`ref<Record<string, number>>`) — Default channel values (DIMMER=255, RGB=0, etc.)
- **`selectedIds`** (`shallowRef<Set>`) — Currently selected fixture/group IDs
- **`engine`** (`markRaw(EffectEngine)`) — The WASM wrapper, entirely outside Vue's tracking

Also holds the engine sync (`engine-sync/`, below), the effects / modifiers packet cache and revision counters (`layoutRevision`, `channelsRevision`, `effectsRevision`). See [Engine & Render Loop](engine.md) for details.

**Model change feed** (`engine-sync/change-feed.ts`): `subscribeModelChanges()` gives a cursor whose `take()` returns the fixtures noted since the last take (the save path's notes: sync hints, model writes, history steps' `serialTouchedFixtures` + `touchedFixtures`; null = unknown, also after > 64k pending notes). Derived state updated per change instead of per scene trigger: canvas records (`FixtureCanvas` → `CanvasSceneEncoder.updateChanged`, plus fixtures whose selection cover / muted / highlight / mark / edit state changed and a rotating 512-record safety window), the view-switch rule (`ViewSwitchTracker`, 256-fixture window), the start- and touched-universe indexes (`FixtureListIndex`: rebuilt when the list version changes or a changed fixture got another key; consumers still get a new Map per scene trigger) and the fixtures' `requires` inputs. The feed says nothing about the list itself: consumers compare `fixtureListVersion()` / the list.

**Drag frames** (`triggerCanvasSync(moved, true)`): the moved fixtures are hinted as positions-only (`EngineSync.hintMoved`): their layout is compared (position delta 0x1C), their chasers are not, and `channelValuesTick` is not bumped. The properties panel's category tabs and markers read `patchRevision` (channel lists / patch) instead of the model tick, so drag frames do not recount them.

**Shared timings** (`utils/engine/timing-intern.ts`): channels loaded from a snapshot share one frozen `stepDuration` / `fadeDuration` object per distinct timing (same keys in the same order); every writer replaces these objects, none mutates one in place.

**Selection cover** (`engine-sync/selection-cover.ts`): `coveredBy(ids)` = `flatFixtures.filter(f => isCoveredBySelection(f, ids))` computed from the selected nodes (fixtures with a selected id, group subtrees, links of selected groups and their subgroups; a selection of > ¼ of the list filters it); memoized per selection set and list array. Used by drag start, swap handles, the properties panel and the canvas selection.

**Fixture index** (`engine-sync/fixture-index.ts`): `getFixtureById(id)` (first match, as `find`), `fixtureIndexOf(fixture)` (as `indexOf`), `fixturesByUniverse` / `usedUniverseSet` / `usedUniverses` (recomputed on list or patch changes, not on moves). The maps are rebuilt only when the flat list's *content* changes (`flatFixtures` is a new array on every tree trigger), so lookups inside loops and per-frame handlers are O(1). Code that runs against another list (replay contexts, snapshots) keeps the per-call helpers of `utils/engine/id-index.ts`.

### Incremental engine sync (1M channels)

`engine-sync/engine-sync.ts` (`EngineSync`) turns model edits into engine packets in proportion to the edit; the store keeps the old call sites and revision semantics:

- **Hints.** `markChannelsDirty(fixtures?)`, `flushEngineOutput(fixtures?)` / `triggerCanvasSync(fixtures?)` take the fixtures the caller changed; history commands declare theirs with `touchedFixtures()` (`engine-sync/touched.ts`; tree-only commands return `[]`, unknown commands nothing). No hint = every fixture is compared. The fixture list itself (add / delete / reorder) is compared on every sync (common prefix / suffix, so an edit costs the changed middle).
- **Shadow** (`model-shadow.ts`, `chaser-records.ts`): per fixture the former fingerprint fields (placement, start address, kind config, beam / channel list identity) and per channel its layout fields and its chaser as the f32 record the packet carries, in typed arrays. A diff classifies a fixture as *moved* (position delta 0x1C), *structural* (full layout 0x14 from cached per-fixture records, `buildLayoutBinCached`) and/or *chasers changed* (channels delta 0x1B with all channels of the changed fixtures). Full packets: first sync / after an engine reset, a patch conflict anywhere (shared DMX slots: which config wins depends on the order of the whole packet, so every change re-sends it as before), deltas outgrowing the last full packet.
- **Model passes on changed fixtures only.** Global bases (former `watchEffect` over all channels) and step gradients (members that moved, were edited or changed with the list). Effect cycles are no model pass any more: the engine derives them (`chaser_cycles.rs`); a member's timing change only rebuilds the effects packet (its representative steps may have changed). `markChannelsDirty` syncs values only (no gradients, as before); what it found is re-examined by the next flush.
- **Intensity:** the 0x18 map (slot → class of covering groups) is rebuilt on patch / group-membership changes while something is dimmed (else an empty map, which gives the same engine list); a fader tick sends only the class factors (0x1D).
- **Overrides** are written into `overrideMap` in place (`triggerRef` + revision), not copied per fader tick.
- **History stacks** (`use-history.ts`) are shallow refs: undo / redo no longer turn commands and every fixture they reference into reactive proxies.
- **Verification:** `engine-sync-equivalence.test.ts` applies random edit sequences (moves, rotations, add / delete / repatch with conflicts, values, chaser timing, ranges, levels, blackout, effects with gradients, overrides, highlight, reorder, undo / redo, worker respawn) to a real store and asserts after every step that the incremental engine renders exactly the frames of a fresh engine fed full packets, and that the model is a fixed point of the former full pipeline. Benchmark: `PM_SCALE_BENCH=1 bunx vitest run app/stores/engine-store-scale.bench.test.ts`.

### Project persistence (local-first, ADR 0004)

`engine-store.ts` only wires its state into the sync layer (`app/utils/sync/`):

- **Engine init** (`initEngine`): idempotent, returns one shared promise (called by `app.vue` and `layouts/project.vue`). It waits for the WASM worker (`engine.ready`), then installs watchers, plugin hooks, the frame consumer and the microtask packet dispatch (ADR 0005 D8; no rAF loop). It never seeds or replaces project state (the old 20-fixture demo grid is gone); `loadProject` awaits it (bounded, 15 s) before applying a project.
- **Open** (`loadProject`): the local working snapshot (IndexedDB `ProjectStore`) is applied first — the project opens offline — plus outbox rows written after it. Without a local copy the project is downloaded once (`load-project` + `pull-changes`); offline that shows *Not available offline*. Local-only projects never call the server.
- **First open download** (`remote-api-load.ts`): `load-project` is read as a stream through the client's authenticated fetch (`functions.url` / `headers` / `fetch`); `LoadBodyReader` (`snapshot-doc/load-stream.ts`) parses one top-level scene node at a time into its doc node, fed in `SLICE_MS` slices, so the ~450 MB body of a 1M-channel project never exists as one text plus object graph. Error responses, non-JSON bodies and mock clients use `functions.invoke` as before.
- **Live-state port** (`engine-state-port.ts`): `capture` = `LiveDoc.capture` (a `SnapshotDoc`, below), `apply` = `applyProjectDoc`, `prepare` = sliced fixture parsing before an apply, `replay` = command registry, then live-op registry (a replayed command marks its `serialTouchedFixtures` stale). The sync engine computes base / rebased / working states only through it.
- **Persist path**: history commands and persistent live-ops → persist queue → outbox row (durable) → SyncEngine push. `markEngineDirty` also schedules the debounced working-snapshot write.

### Snapshot documents (save path at 1M channels, `utils/sync/snapshot-doc/`)

A project at 1M channels is ~370–450 MB of snapshot JSON; copying, hashing or structured-cloning it per edit froze the app for seconds. The save path therefore works on **`SnapshotDoc`s**: `head` (every snapshot field but the scene, a plain copy) + the scene tree, in which groups are small records and every fixture is an immutable **fragment** — the canonical JSON of `serializeFixture` (sorted keys, the old hash's canonical text) with a 128-bit hash (`fixture-fragment.ts`, `fragment-hash.ts`).

- **Fragment cache** (`fragment-cache.ts`, `live-doc.ts`; one `LiveDoc` in the engine store): a capture reuses the fragment of every fixture not noted as changed, so it costs the edit plus one tree walk. Notes come from the same hints the engine sync gets (`flushEngineOutput` / `markChannelsDirty` / `triggerCanvasSync` fixtures, history steps via `serialTouchedFixtures` = `touchedFixtures()` + fixtures renamed by `RenameNode`, also in composites) and from the sync's own model writes (`EngineSync` `onModelWrite`: bases baked by `bakeBase`, effect cycles, gradients). No hint = every fixture is stale (epoch bump, O(1)); a revalidation keeps fragments whose text did not change. `prewarm` rebuilds stale fragments in 8 ms slices before a working write, before the sync checkpoint (`ProjectStatePort.prewarm`, `checkpointBase`) and before a server snapshot save, so no synchronous capture re-serializes the project; the open's engine flush runs under `whileApplying` (the cache is exactly what the open seeded) and only when changes were replayed on top of the snapshot (`OpenedProject.replayed`; otherwise the apply's own sync already sent exactly this state), and modifier edits (`SetModifiersCommand`, `modifier.update` / `modifier.sync`) name no fixture; `scrub` re-verifies a rotating window (2 ms per write), so a mutation path that forgot its hint is persisted later instead of never. Equivalence: `snapshot-doc/live-doc-store.test.ts` (random edits on a real store: capture = fresh serialization after every step).
- **Load**: `deserializeDoc` parses fragments (owned, no copies); `LiveDoc.prepare` does it in slices before the synchronous apply (`openFromLocal` / `openFromServer`); the cache is seeded with the fragment every fixture came from. An apply keeps live fixtures whose fragment equals the target's (rebase).
- **IndexedDB** (`ProjectStore` v2, `doc-chunks.ts`): base and working snapshot are manifests (head, tree skeleton, chunk keys) + content-addressed chunks of consecutive fragments (content-defined boundaries, ≤ 1 M chars). A write stores only chunks the project lacks and deletes chunks neither manifest references, in one transaction; a single-pixel edit writes one chunk. New chunks are built in 8 ms slices (`DocChunker.encodeSliced`; the first save after an open from the server builds all of them). Overlapping reads (the open reads working and base at once) fetch and parse each shared chunk once, so both docs hold the same fragment objects and the chunker (which remembers both) reuses every chunk on the first checkpoint after the open. Version-1 snapshot records are dropped on upgrade (no migration).
- **Incremental capture**: the fragment cache reports the fixtures whose fragment may have changed since the last capture (`takeChanges`; null after an unknown note). While every node list holds the same nodes (pointer compare), `LiveDoc.capture` copies the previous doc's lists on write and replaces only those fragments and changed group records; otherwise it walks the tree (`captureStats`). `DocChunker.encode` reuses a remembered chunk at a chunk start when the same fragments follow (no text access; boundary candidates `fragment.cut` are computed once per fragment); remembered chunks rebuild their text from the fragments only when written again, so storage chunks are no second copy of every fragment text.
- **Hash** (`docContentHash`): SHA-256 over the canonical head without `clockEpoch` and the tree tokens (`F<fragment hash>`, groups without `expanded`), each node list digested in position-based blocks of 1024 nodes (128-bit hash per block, memoized for fragment-only blocks) — same equality semantics as the old full-string hash (`snapshot-hash-equivalence.test.ts`).
- **Server** (`utils/sync/wire/`, measurements and limits: [cloud-sync-scale-notes.md](cloud-sync-scale-notes.md)): a snapshot that fits `SERVER_SNAPSHOT_MAX_BYTES` (40 MiB, an estimate from the edge-function limits: 256 MB memory, 2 s CPU) is sent as the full `ProjectSnapshot` JSON built from the fragments (`server-body.ts`, never an object graph), because the server's SQL reads `sceneNodes` (version-history counts, hover preview, highlights, share page). Above it the snapshot is sent **compact** (`snapshot-codec.ts`): plain head, the scene as independently deflated base64 segments under `~pmz` (cached by fragment hashes: an edit recompresses one ≤ 1 MB segment); 1M channels ≈ 17–26 MB. Every download path expands it (`load-project` streamed / invoke, restore, version details). For compact versions the server-side fixture counts, preview layout, fixture highlights and share-page patch are empty. Encoding runs off the main thread also for the first save of a session (every segment new): the scene is walked lazily (yielding every 8 ms) and new segments are deflated in a dedicated worker (`segment-deflate.ts`, same fflate code and bytes, ≤ 4 in flight; inline one per task without a worker), and the body is assembled from the base64 segments without stringifying the segment list; `docContentHash` yields between its 1024-node blocks. Only a snapshot over the limit even compact (≈ 1.5M+ channels) is not saved: `too-large` then shows as the sync status error (`SyncEngine.reportSnapshotSave`, D5 safety snapshot likewise) until a later save succeeds; the change log stays authoritative.
- **Change rows** (`wire/change-codec.ts`): payloads ≥ 2 KB are pushed and stored as `{ "~pmz": base64(deflate(json)) }`, per-channel changes (`SetChannelValues` / `SetChannelRange`, also inside a `Composite`) in a columnar form (each fixture id and each distinct state once). Pull, `load-project` tail and realtime decode to exactly the former payload. Push requests close at ~4 MB. A realtime row without its payload (Supabase drops values from CDC events above 1 MB) is not recorded: realtime rows wait for the next pull, which applies them in server order.
- **Export** builds `project.json` bytes from the fragments; import converts the parsed snapshot with `docFromSnapshot`.
- Numbers: `app/utils/sync/persistence-scale.bench.test.ts` (Node), `tests/persistence-browser/RESULTS.md` (Chromium).
- **Safety gate**: nothing is persisted for a project before its state is applied. `closeSession` calls `setPersistProjectId(null)` (the persist queue drops entries while no project is applied) and disarms the server-snapshot autosave; `loadProject` re-opens the gate only after the apply, right before the session (writer, sync engine, autosave) starts. A closed session's `doSaveSnapshot` is a no-op.
- Details: [offline/wp-sync.md](offline/wp-sync.md).

### connections-store.ts

Registry of active connectors. The engine store's preview consumer feeds the legacy path once per preview (ADR 0005 D3), skipping connectors whose output sink the engine host runs (`OutputRouter.running()`):

- **`sendFrame(dmxBuffer, skip)`** — Calls `connector.sendFrame()` per mapped universe on connected connectors (DMX-output connectors)
- **`notifyEngineState(state, skip)`** — Calls `connector.onEngineState()` on connected connectors (connectors without DMX outputs, e.g. the ESP-NOW bridge)

## Reactivity Strategy (Data-Oriented Design)

The model is built for 1M channels: no per-channel Vue reactivity.

1. **`engine` is `markRaw()`** — The `EffectEngine` and its buffers live outside Vue's observation.

2. **Plain model objects** — `sceneNodes` is a `shallowRef`; fixtures, channels and their `chaserConfig` are plain objects (no `reactive()`, no proxies). Adding/removing fixtures triggers the array (`triggerRef`); deep writes such as `channel.chaserConfig.stepValues[0] = v` notify nobody by themselves.

3. **Coarse signals** — UI derived from the model reads one of these inside its `computed` / watcher / render:
   - `engineStore.channelValuesTick` — channel values (chaser configs). Bumped synchronously by every `markChannelsDirty()`, by `flushEngineOutput()` / `triggerCanvasSync()` without a hint or when a hinted fixture's values differ from the last sync (a drag that only moves fixtures leaves value readers alone), by every history step that may have changed values (synchronously after the command: unknown commands, or declared fixtures whose chasers differ from the last sync) and by a flush whose bases / cycles / gradients rewrote values. A writer of chaser values must call one of these (or go through a history command).
   - `history.version` — any executed / undone / redone command.
   - `layoutRevision` / `channelsRevision` and `modelTick` (`utils/extensions/model-tick.ts`, scope projections) — layout and other non-value model changes.

   Readers of values: colour / pan-tilt / property controls, steps chaser (`useActiveEffect().stepsChaser`, `useChaserSteps`), effect timeline host, steps tab swatches, presets "unsaved" list and workspace indicator, properties-panel modified categories, and `channelView` (extension scope views, `getFixture`).

4. **Explicit packet rebuilds** — the engine store rebuilds binary packets on explicit calls and revision changes, never through deep watchers (see [engine.md](engine.md)).

## The History Ticker

`useHistory()` exposes a reactive `version`, bumped on every command execute / undo / redo. The engine store's watcher on it calls `triggerRef(sceneNodes)`, bumps `channelValuesTick` and flushes the engine, so undo/redo reaches both the UI and the engine.

```typescript
// UI component example
const currentChannelValue = computed(() => {
  void engineStore.channelValuesTick; // explicit dependency: plain chaser configs
  return selectedFixture.channels[0].chaserConfig.stepValues[0];
});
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
