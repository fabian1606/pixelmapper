# RDM device setup ("Set up devices")

Status: implemented 2026-11-15 (replaces Add / Add all, the per-port *Assign Devices* dialog, *Assign free address* and the per-node *Auto-address*).
Code: `extensions/connector-artnet/devices/setup/` (logic) and `extensions/connector-artnet/components/setup/` (UI).

## Why

The rig is already hanging, so when a user starts RDM they want **every connected fixture in the project, in the right physical order, without overlapping addresses, in the right mode**. Ports and universes don't matter to them. What got in the way before:

- Devices the node still remembered from earlier connections were added too.
- The order of RDM answers is random, so the physical order had to be fixed afterwards by swapping fixtures.
- *Add* took each device's current address, and devices from the factory or from another project overlapped. Packing them gap-free right away was wrong when they were already addressed in another order.
- The Assign dialog worked per port, mixed device and fixture columns in a table and used a draft with a Save button. Users expected each click to count.
- Modes had to be changed fixture by fixture.

**Key point:** RDM Identify does not need unique DMX addresses, so a device can be placed before it is addressed. Addressing then follows the canvas order, which is exactly the physical order.

## Flow

```
Connectors page:  RDM · 31 devices · 3 universes · 6 not placed   [Scan] [Set up devices…]
Node card toolbar:                                                 [Set up devices…] [Update tubes…]

Set up devices  ── [1 Place] [2 Patch] ─────────────────────── ✕
  Place   queue: To place / Done / Not available (collapsed)  |  the editor canvas (host view sceneCanvas)
          device blinks → click its fixture (applies now) → device + fixture blink together
          → Next (Enter) / Skip
  Patch   Mode per model (dropdown)  ·  the raw-mode grid (host view addressGrid)  ·  [Auto-address in order] [Fix overlaps]
```

- **Scan** (`scanAll`): `todControl` flush on every port of every node with a connector.
- **Device list** (`setupDeviceList`): present devices of all nodes. Devices that are listed in the TOD but never answered (`noAnswer && !info`) and devices that can't be matched (for example ones without a DMX footprint) go into the collapsed *Not available* group and are never queued.
- **No draft, no Save, no Cancel.** Every action is a normal history step, so Cmd+Z works. Closing the dialog keeps everything, and reopening continues where the user left off: placed devices are under *Done*.

## Place (`place.ts`, `use-place-session.ts`)

- **The device wins.** Placing links the device to the fixture, and the fixture takes the device's current address (in the universe of the device's port) and the mode of its personality. Nothing is written to the device; that is Patch's job. That's why any fixture of the device's definition is a candidate, whatever universe it is in. One undo step: `Place <fixture name>`, run as this extension, so the patch sync does not echo it.
- **One fixture per device.** If the fixture had another device, that device loses the link and goes back to the queue. The device's previous fixture loses its link too.
- **The canvas is the editor's** (`useHostView('sceneCanvas')`, API 1.12; `PlaceCanvas.vue`) with two tools at the top centre (the device line sits bottom-left): **Select** (V) — a click places the blinking device; **Move** (M) — the editor's arranging tools (selection `multi`, `move`, `rotate`, `swap`), clicks don't place. One canvas instance for both (camera stays); the props follow the tool. Fixture names are shown at every zoom level (`labels: 'always'`; renderer `set_always_labels`, local renderer only — the editor keeps names from zoom 1.5 on).
- **States in the Select tool** — one visual channel per meaning, strongest first, neutral except the current one (yellow = "this one", white = "possible"):

  | Level | State | Channel | Drawn as |
  |---|---|---|---|
  | 3 | the blinking device is placed here | ring colour + motion | the same ring in the selection yellow (`marks` → `current`) and it blinks white with the device (`highlight`, per fixture id, 2 Hz — independent of DMX addresses, nothing is output) |
  | 2 | can be this device, free | outline | bright ring (`marks` → `available`) |
  | 2 | can be this device, taken by another | outline + mark | the same ring + check badge (`taken`) — the ring keeps it clearly pickable; a click moves the device there |
  | 0 | cannot be this device | opacity | greyed out (`dimmed`, 22 %) |

  The ring always means "clickable"; "taken" is only added on top. All marks are the same ring (offset, width, corners) — only the colour differs. Move tool: no marks, nothing greyed out, the placed fixture still blinks.
- **Placeholders — only after confirmation** (`planPlaceholders` → `PlaceholderConfirm.vue` → `createPlaceholders`; state in `use-placeholders.ts`): when the dialog opens, every device is matched once (`matchDevice`: lookup, otherwise a generated definition). Per definition, the devices beyond the free candidates (fixtures of that definition with no present device linked) need a placeholder. Nothing is created yet: an overlay asks *Add fixtures to the project?* with the count per model ("XBAR500 LED Tube × 12"). **Add N fixtures** creates them unlinked, named `<model> <n>` (continuing existing numbers), at their device's address, in a row below the scene or centred on an empty canvas (two undo steps, add and arrange, because `addFixtures` has no position). **Not now** keeps the project as it is; the devices stay in the queue, and *+ Add fixtures for N devices…* below the queue asks again.
- **Confirmation by blinking.** After a click the device stays selected. The fixture in the preview pulses while the device blinks (RDM Identify), and clicking another fixture moves the link. *Next* (Enter) goes to the next unplaced device; on an unplaced device the button reads *Skip*. Only the selected device blinks, and Identify switches off when the selection changes, the tab switches or the dialog closes.
- **Right-click** (`SetupContextMenu.vue`, actions in `place-actions.ts`): on a fixture with a device (canvas) or a placed device row → **Unlink** (one undo step; the fixture stays, the device goes back to the queue). On empty canvas while a device blinks → **Add as new fixture here**; on a device row → **Add as new fixture** (below the scene). Adding a new fixture works even when fixtures of the model exist: device's definition, address and mode, named `<model> <n>`, linked right away (its previous fixture loses the link). That makes two undo steps (add + link, then position), because `move` resolves its fixture when it is created.
- **Rotation** is not part of the flow. A fixture that hangs the other way round is rotated by 180° on the canvas.

## Patch (`patch.ts`, `use-patch-session.ts`, `addressing.ts`)

- **Mode per model** (`modelGroups`, `setModelMode`): one dropdown per definition of the placed devices, listing only modes with an RDM personality (from `findFixtureDefinitionByRdm`). If the fixtures' modes differ it shows *Mixed*. Choosing a mode sets it on all fixtures of the model (one undo step), then writes DMX_PERSONALITY and DMX_START_ADDRESS per device (`writeToDevice`). Failures are reported per device.
- **Address grid** — the app's raw-mode `AddressGrid` (`useHostView('addressGrid')`, API 1.12) limited to the universes with placed devices (`universes`), selection owned by the dialog (`selectedIds` + `select`: the selected fixture's device blinks). Overlapping channels are red (also in the raw mode). Dragging is a normal user change through the history, so the patch sync writes the new address to a placed device; the grid refuses drops onto occupied channels like in the raw mode.
- **Auto-address in order** (`autoAddress(runtime, null, 'pack')`): all placed devices of all nodes, per port universe in canvas order, gap-free from the first free address.
- **Fix overlaps** (`autoAddress(runtime, null, 'fix-overlaps')`): every target keeps its address unless it overlaps something (another fixture, a device, an earlier target) or leaves the universe. Only those devices move, to the first free gap. Use this when the devices were already addressed in another project.
- In both modes, everything that isn't a target stays put and counts as occupied, in particular **fixtures without RDM**, which are expected in the same universe. RDM SETs go first, then one batch moves the fixtures of the devices that acknowledged. Failures are per device and listed in the footer.
- A device can only live in the universe of its port, which is fixed by the wiring. The UI spans all universes, but dragging stays within a universe.

## Host views (API 1.12)

Extensions may not import app components, so the host hands out its own: `useHostView(name)` returns the component (or null on a headless host); contracts in `packages/extension-api/src/host-views.ts`.

- **`sceneCanvas`** → `app/components/extension-host/SceneCanvasHostView.vue` → **`FixtureEditor`**, the editor canvas itself. Its `features` prop (`app/components/engine/canvas-features.ts`) decides what it offers; the editor passes nothing (= `EDITOR_CANVAS_FEATURES`, everything). The adapter starts from `VIEW_CANVAS_FEATURES` (renderer `local` = own WebGL context on the main thread, no collaboration, sidebar hover, scene drop, effect overlay or per-face camera store) and lets the extension switch on `selection` (`multi` / `single` / `none`), `move`, `rotate`, `swap`, `kindHandles`. Gestures that are off do nothing in `useSelection` (no marquee, no Shift line, no drag, no rotation zone, no handles); swap handles, overlays and broadcasts don't exist. `pickable` + `pick` add a pick mode (a press on a pickable fixture released within 4 px picks it; a drag still moves), `dimmed` greys fixtures out (`FixtureCanvasData.muted` in `rs-engine-canvas`: body, light and label at 22 % alpha), `marks` draws pick marks (`FixtureCanvasData.mark`: one ring shape — `current` yellow, `available` white, `taken` white + check badge), `highlight` makes fixtures blink white on the canvas by id (`FixtureCanvasData.highlighted`, 2 Hz / 50 %; the engine's Highlight works on DMX channels and would make every fixture on the same addresses blink).
- **`addressGrid`** → `app/components/design/AddressGrid.vue` with `universes` and a caller-owned selection (`selectedIds` + `select`).
- `FixtureCanvas` `renderer: 'local'`: no transfer to the worker; `init_gl` on its own element, draws every frame with `engineStore.getOutputBuffer()`, hit-tests as before. Any number of local views can coexist with the editor's worker canvas.
- `FixtureView.size` is now normalized like `position` (it used to be in fixture units: 1 = 36 world px).

## Where things live

| Piece | File |
|---|---|
| Device list, Scan | `devices/setup/setup-devices.ts` |
| Place, placeholders | `devices/setup/place.ts`, `devices/setup/row-layout.ts` |
| Place session (queue, blink, Next) | `devices/setup/use-place-session.ts` |
| Mode per model | `devices/setup/patch.ts` |
| Patch session, overlap count | `devices/setup/use-patch-session.ts`, `devices/setup/overlaps.ts` |
| Pack / fix-overlaps | `devices/addressing.ts` (`autoAddress`) |
| Dialog, tabs | `components/setup/SetupDevicesDialog.vue`, `PlaceTab.vue`, `PlaceQueue.vue`, `PatchTab.vue`, `PatchModeList.vue` |
| Connectors-page line | `components/setup/RdmSetupBar.vue` (slot `connections/outputs:before`) |
| Host views | `packages/extension-api/src/host-views.ts`, `app/components/extension-host/SceneCanvasHostView.vue`, `app/components/engine/canvas-features.ts` |
| Tests | `devices/setup/setup.test.ts`, `devices/setup/geometry.test.ts`, `card/node-card-devices.test.ts` |

## Later

- **Camera locator app:** a phone app lights the devices one after another (over RDM, or over DMX by address, which also works for fixtures without RDM), recognises them in the camera image and delivers positions. It would be a second source next to the click in the Place tab. The seam is `placeDevice` (device → fixture) plus `move` for positions, so the UI is not involved.
