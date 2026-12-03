# Ansichten (Top / Front / Side …): Umsetzungsplan

Stand: 06.11.2026. UI-Texte in der App sind englisch, auch wenn dieses Dokument deutsche Begriffe nutzt.

## Ziel

Fixtures, die im Raum nicht flach liegen (z. B. sechs Türme mit hochkant montierten Bars), sollen im 2D-Editor bearbeitet und mit Effekten bespielt werden können. Der 2D-Editor bekommt dafür neben der Draufsicht weitere **Ansichten**: orthogonale Projektionen der echten 3D-Head-Positionen auf eine Würfelseite.

## Entscheidungen

| # | Entscheidung |
|---|---|
| E1 | **Echte 3D-Head-Positionen.** Tilt (`tiltX`) und Roll (`rollZ`) gehen in die Head-Positionen ein, die die Engine, das Canvas und die Agenten-Tools sehen. Heute tun sie das nicht: Das Layout-Paket nutzt nur den Yaw, und z ist pro Fixture konstant. |
| E2 | **Ansichten = feste Würfelseiten.** `top`, `bottom`, `front`, `back`, `left`, `right`. Keine eigenen Ansichten. |
| E3 | **Effekte rechnen 2D in ihrer Ansicht.** Jeder Effekt bzw. jede Modifier-Instanz speichert eine Ansicht. Die Engine projiziert die Heads auf diese Ansicht und rechnet wie heute in 2D. Die Tiefe wird ignoriert. |
| E4 | **Die Ansicht eines Effekts bleibt, wie sie ist.** Ein neuer Effekt übernimmt die aktuelle Canvas-Ansicht. Danach ändert sie sich nicht, auch nicht, wenn Fixtures gedreht werden oder die Ansicht verschwindet. |
| E5 | **Automatisch eingeblendet.** Der Ansichtswechsler erscheint erst, wenn er gebraucht wird (siehe Phase 2). Bis dahin gibt es nur Top. |
| E6 | **View Cube.** Der Wechsler ist ein CAD-artiger Würfel, schwebend oben links, ohne Hintergrund und weniger prominent als die Toolbar. Ein Klick auf eine Seite wechselt die Ansicht. |

**Begriff:** Im Effekt-Editor heißt „Ebene“ schon Steps / Motion / Texture (`EffectLayer`). Das neue Konzept heißt deshalb **Ansicht**, im Code `ViewFace`, und nie „Ebene“ oder „Layer“.

## Projektionen

Welt: x nach rechts, y nach unten (Draufsicht), z = Höhe, alles normalisiert in Einheiten von `WORLD_WIDTH` (`positionZ`). Eine Ansicht bildet (x, y, z) auf Canvas-Koordinaten (u, v) und eine Tiefe d ab. u läuft nach rechts, v nach unten, ein kleineres d liegt näher an der Kamera.

| Face | Kamera blickt … | u | v | d |
|---|---|---|---|---|
| `top` | von oben nach unten | x | y | −z |
| `bottom` | von unten nach oben | x | 1 − y | z |
| `front` | aus +y Richtung −y | x | −z | −y |
| `back` | aus −y Richtung +y | 1 − x | −z | y |
| `right` | aus +x Richtung −x | 1 − y | −z | −x |
| `left` | aus −x Richtung +x | y | −z | x |

`top` ist die Identität. Bestehende Projekte und Effekte verhalten sich also unverändert, solange nichts gekippt ist.

**Höhe ist unbegrenzt.** Wie x und y in der Draufsicht hat z keinen einstellbaren Bereich und keine Raumhöhe. Es gibt keine Normierung auf 0–1 und keine Begrenzung. In Front und Side liegt der Boden (z = 0) bei v = 0, darüber geht es beliebig weit nach oben (negatives v). Das Canvas zeichnet dort statt der Welt-Box nur eine Bodenlinie.

---

## Phase 1: Echte 3D-Head-Positionen

Das ist das Fundament. Danach stimmt jede Projektion.

1. **Neues reines Modul `app/utils/geometry/fixture-world-3d.ts`** (ohne three.js, damit Worker, Tests und Agenten es nutzen können):
   - `fixtureLocalToWorld3(f, localPx: Vec2): Vec3` wendet zuerst den Yaw an wie heute (`kindToWorld` bzw. die Rechnung in `beamWorldPx`), danach Tilt und Roll um den Fixture-Ursprung. Die Euler-Reihenfolge ist dieselbe wie in `fixture-adapter.ts` (`'YXZ'`, Tilt um X, Roll um Z). Das Ergebnis ist normalisiert, z = `positionZ` + Höhen-Offset.
   - `beamWorld3(f, beam): Vec3` liefert das 3D-Gegenstück zu `beamWorldPx` ([kind-host.ts:203](../app/utils/kinds/kind-host.ts)).
   - Test: Eine liegende Bar bleibt unverändert. Eine Bar mit `tiltX = 90` hat für alle Heads gleiche x/y und verteilt z über ihre Länge.
2. **3D-Viewport auf das Modul umstellen**, damit die Tilt-Rechnung nur noch einmal existiert. In [fixture-adapter.ts:250-265](../app/components/three/scene/fixture-adapter.ts) ersetzt `toWorld` die eigene Euler-Rechnung. Ein Paritätstest gegen die bisherige Ausgabe sichert das ab.
3. **Layout-Paket:** [binary-encoder.ts `buildLayoutBin`](../app/utils/connectors/binary-encoder.ts) schreibt `world_x/y/z` aus `beamWorld3`. Das Format bleibt gleich, x/y sind jetzt die Draufsicht der echten Position und z ist pro Head korrekt. Kein ABI-Bump nötig (Breaking Changes sind ok).
4. **Weitere Nutzer von `beamWorldPx`** umstellen, wo die Position in den Raum gemeint ist:
   - [pattern-fixtures.ts](../app/utils/effects/pattern-fixtures.ts) (Reihenfolge der Pattern-Heads)
   - `app/utils/observability/targets.ts` (`headSamples`) und das Screenshot-`stage-model.ts`
   - Orientierung in den Agent-Operationen (`core/orientation.ts`): Bei gekippten Fixtures enthält `orientation.runs` auch `bottom→top` / `top→bottom (vertical)`. Zusätzlich liefert `axis` eine z-Komponente.
5. **Engine:** In `rs-engine/core` bleibt alles gleich. Heads bekommen ihr z schon aus dem Paket ([engine.rs:184](../rs-engine/core/src/engine.rs)), es stimmt jetzt nur.

**Ergebnis:** Die Engine kennt die echten Höhen. In der Draufsicht fällt eine senkrechte Tube auf einen Punkt zusammen. Das ist korrekt, im Canvas aber erst nach Phase 3 sauber dargestellt.

## Phase 2: Ansichtsmodell

1. **`app/utils/views/view-faces.ts`** (rein, getestet):
   - `type ViewFace = 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right'`
   - `project(face, p: Vec3): { u, v, d }` nach der Tabelle oben
   - `unproject(face, u, v, keep: Vec3): Vec3`: Setzt die beiden Achsen der Ansicht und behält die Tiefenachse aus `keep`. Wird für das Verschieben in Phase 4 gebraucht.
   - `projectLinear(face, axis: Vec3): Vec2` für Richtungen (Fixture-Achsen im Canvas, Phase 3)
2. **Erkennung `needsViewSwitch(fixtures, effects): boolean`** (rein). Liefert true, wenn eine dieser Bedingungen gilt:
   - ein Fixture hat `tiltX` oder `rollZ` ≠ 0 (Toleranz 0,5°),
   - die Heads haben unterschiedliche Höhen, Spannweite > 0,25 m,
   - ein Effekt oder eine Modifier-Instanz hat eine Ansicht ≠ `top` (sonst wäre ein solcher Effekt nicht mehr bearbeitbar).
3. **UI-State:** Die aktuelle Ansicht und eine eigene Kamera pro Ansicht kommen in den Editor-Viewport-State ([use-editor-viewport.ts](../app/components/engine/composables/use-editor-viewport.ts) / [use-camera.ts](../app/components/engine/composables/use-camera.ts)). Beides ist reiner UI-State: nicht im Projekt, nicht in der Undo-History. Fällt `needsViewSwitch` auf false, springt die Ansicht zurück auf `top`.

## Phase 3: 2D-Canvas zeichnet die Projektion

1. **Payload in [FixtureCanvas.vue](../app/components/engine/FixtureCanvas.vue)** (Fixture-Serialisierung ab ~Z. 80) projiziert für die aktuelle Ansicht:
   - **Kind-Fixtures:** Body-Primitive und Emitter sind schon Weltpunkte ([kind-canvas.ts](../app/utils/kinds/kind-canvas.ts) `kindCanvasFields`). Jeder Punkt wird mit `fixtureLocalToWorld3` und dann `project` umgerechnet. Die AABB wird aus den projizierten Punkten neu berechnet.
   - **Klassische Fixtures:** Statt `rotation` gibt es eine 2×2-Matrix `transform: [a, b, c, d]`, die projizierten lokalen x- und y-Achsen (`projectLinear` der gekippten Achsen). In der Draufsicht ohne Tilt entspricht sie genau der bisherigen Rotation.
   - `depth` pro Fixture für die Zeichenreihenfolge.
   - Die Payload wird nur neu gebaut, wenn sich die Ansicht ändert (wie heute bei Fixture-Änderungen, kein Pro-Frame-Aufwand).
2. **rs-engine-canvas:**
   - `types.rs` `FixtureCanvasData`: `rotation` → `transform: [f32; 4]`, dazu `depth: f32`.
   - `render.rs`: Body, SVG und Beams mit der Matrix zeichnen (`canvas.transform(a, b, c, d, x, y)` statt `rotate`). Eine entartete Matrix (Bar zeigt genau auf die Kamera) bekommt eine Mindestgröße, damit sie als Punkt sichtbar bleibt. Fixtures werden nach `depth` sortiert gezeichnet, die nächsten zuletzt.
   - `spatial.rs` (R-Tree, `rotation` in Z. 13–29): Bounds aus der Matrix. `hit_test` liefert das vorderste Fixture. Neu ist `hit_test_stack(vx, vy) -> Array` mit allen Treffern nach Tiefe, für das Durchklicken in Phase 4.
   - `hit_test_rotation_zone` gibt es nur in `top`/`bottom` (Yaw). In Front und Side ist die Drehzone vorerst aus, siehe offene Frage F2.
   - `wasm_bindings.rs` und [engine-abi.ts](../app/utils/engine/engine-abi.ts) um die neuen Funktionen ergänzen.
3. **Versionsvorschau** (`app/utils/sync/version-preview/preview-canvas-data.ts`) nutzt das neue Feld und bleibt immer `top`.

## Phase 4: Bearbeiten in einer Ansicht

1. **Verschieben** ([use-selection.ts](../app/components/engine/composables/use-selection.ts) ~Z. 471, [use-workspace-operations.ts](../app/components/engine/composables/use-workspace-operations.ts)): Der Drag rechnet in (u, v), dann `unproject` mit der Tiefe des Fixtures. In Front ändert das x und z, y bleibt. `MoveFixtureCommand` kann `z` schon ([move-fixture-command.ts:54](../app/components/engine/commands/move-fixture-command.ts)). Hilfslinien und Snapping laufen auf den projizierten Koordinaten.
2. **Auswahl bei Überdeckung** ([fixture-click.ts](../app/components/engine/canvas-tools/fixture-click.ts)): Der erste Klick wählt das vorderste Fixture. Ein weiterer Klick an derselben Stelle (Toleranz wenige px) wählt das nächste aus `hit_test_stack`. Marquee wählt alles im Rahmen, auch Verdecktes. Der Assign-Modus der Effect-Timeline nutzt denselben Pfad.
3. **Verdeckte Fixtures:** Fixtures, die hinter einem anderen liegen, werden leicht abgedunkelt gezeichnet, aber nur ihr Body, nicht ihre Lichtfarbe.

## Phase 5: Effekte rechnen in ihrer Ansicht

1. **Datenmodell:**
   - Die Ansicht liegt auf jedem **Element** eines Effekts: `MotionSegment.view?`, `Texture.view?`, `StepGradient.view?` in [effects/types.ts](../app/utils/effects/types.ts) (fehlt = `top`, gespeichert nur wenn nicht `top`). `Effect.view` gibt es nicht mehr (siehe „Ansicht pro Element“).
   - `ModifierInstance.view?: ViewFace` in [engine/types.ts](../app/utils/engine/types.ts), für die Modifier, die noch im Einsatz sind.
   - Beim Anlegen bekommt jedes neue Element die aktuelle Canvas-Ansicht (`withFace` in [bound-views.ts](../app/utils/views/bound-views.ts)): Canvas-Gesten (`segmentFromGesture`, Gesture trägt `face`), Gradient-Tool (`GradientDrag.face`), Timeline-Klick / „+“, Panel-„+“ und die Texture-One-Shots der Toolbar. Art ändern, Splitten, Kopieren behalten die Ansicht des Elements. Agenten-Operationen (`modifiers.add` usw.) bekommen einen optionalen Parameter `view`.
2. **Pakete:**
   - `buildEffectsBin` schreibt pro Motion-Segment und pro Textur ein `u8` für die Ansicht → `EFFECTS_BIN_VERSION = 5` (v4 hatte noch ein Byte pro Effekt).
   - `buildModifiersBin` schreibt pro Instanz ein `u8` → `MODIFIERS_BIN_VERSION = 3`.
   - `ENGINE_ABI_VERSION` 6 → 8 (7: Ansicht pro Effekt, 8: pro Element), ebenso `engine_abi_version()` in Rust. Das ESP32 betrifft das nicht: Es parst diese Pakete nicht.
3. **rs-engine/core:**
   - Neues Modul `view.rs`: `ViewFace::from_id`, `project(x, y, z) -> (u, v)`. Die Tabelle wird mit gemeinsamen Testvektoren (`view_vectors.json`, wie `timing_vectors.json`) gegen die TS-Version geprüft.
   - **Cache:** pro Ansicht, die ein Effekt nutzt, die projizierten (u, v) aller Targets und Heads, neu berechnet nur bei Layout-Änderung. Ebenso ein `Room` pro Ansicht (`Room::from_points` auf den projizierten Punkten), damit `U`/`V` zur Ansicht passen.
   - **Modifier** ([engine.rs ~Z. 790–830](../rs-engine/core/src/engine.rs)): `x, y` kommen aus dem Cache der Instanz-Ansicht, bevor `distribution.sample` und `sample::X/Y` gesetzt werden. `sample::Z` bleibt die echte Höhe.
   - **Effekte** ([effects.rs ~Z. 100–110](../rs-engine/core/src/effects.rs)): `mask`, `anchor_weight` und `tex.value` bekommen die projizierten Koordinaten der Effekt-Ansicht statt `t.world_x/y`.
   - Plugins bleiben unverändert. Sie sehen wie bisher 2D-Koordinaten, jetzt in ihrer Ansicht.
4. **TS-Spiegel:**
   - `app/utils/engine/distribution/sample.ts` (Paritätstest gegen Rust) bekommt die Projektion.
   - Die Pattern-Reihenfolge (`patternFixtures`) projiziert auf die Ansicht des Pattern-Segments (Canvas und Panel, „Lit at once“).
5. **Canvas-Overlays** (`EffectCanvasOverlay.vue`, `motion-gestures.ts`, `gradient-overlay.ts`, `pattern-overlay.ts`, `canvas-hints`): Sie rechnen schon in Canvas-Koordinaten und funktionieren damit in jeder Ansicht. Glyphen und Handles erscheinen nur für Elemente, deren Ansicht gleich der aktuellen ist; Elemente anderer Ansichten werden auf dem Canvas nicht gezeichnet. Die Werkzeuge sind in jeder Ansicht verfügbar (kein Gating auf Effekt-Ebene mehr). Fokussiert man ein Element einer anderen Ansicht, wechselt das Canvas in dessen Ansicht (F1). Die Timeline zeigt auf Blöcken von Nicht-Top-Elementen ein kleines Label (`FRONT`).

## Phase 6: View Cube

1. **`app/components/engine/canvas-tools/ViewCube.vue`** in [FixtureWorkspace.vue](../app/components/engine/FixtureWorkspace.vue):
   - Schwebt oben links, ohne Hintergrund und kleiner als die Toolbar. Wird nur gerendert, wenn `needsViewSwitch` true ist.
   - CSS-3D-Würfel (`transform-style: preserve-3d`) mit sechs Flächen: `TOP`, `BOTTOM`, `FRONT`, `BACK`, `LEFT`, `RIGHT`. Er ist so gedreht, dass die aktuelle Fläche zur Kamera zeigt und die Nachbarflächen schräg sichtbar und klickbar sind. Der Wechsel ist animiert (~200 ms).
   - Klick auf eine Fläche wechselt die Ansicht. Die Kamera der Ansicht wird wiederhergestellt, beim ersten Besuch gibt es ein Fit.
   - Bei Floating-Overlays den Sidebar-Close-Ignore beachten (`FLOATING_OVERLAY_SELECTORS`).
2. **Shortcuts** in `shortcut-registry.ts`: `view.top`, `view.front`, `view.right`, … (Scope `design`, rebindbar).

## Phase 7: Doku und Tests

- `architecture.md`: Abschnitt „View faces“ mit Kurzbeschreibung und Link auf dieses Dokument. `architecture/engine.md`: Projektion pro Effekt, Paketversionen. `architecture/operations.md` „Coordinates“: z pro Head, `orientation` mit Vertikal-Richtung, Parameter `view`.
- Tests (Vitest bzw. `cargo test`):
  - `fixture-world-3d`: liegend, `tiltX` 90°, Roll, Kind-Fixtures. Parität mit dem 3D-Adapter.
  - `view-faces`: Tabelle, `project`/`unproject` als Roundtrip, gemeinsame Vektoren mit Rust.
  - `needsViewSwitch`: die drei Auslöser.
  - Engine: Ein Front-Effekt mit linearer Verteilung von oben nach unten über sechs senkrechte Bars. Jede Bar sieht den Verlauf über ihre Länge, und alle Bars laufen synchron.
  - Canvas: `hit_test_stack`-Reihenfolge, entartete Matrix.
  - Paket-Encoder: neue Versionen und das `view`-Byte.

## Reihenfolge und Meilensteine

| Schritt | Phasen | Sichtbares Ergebnis |
|---|---|---|
| M1 | 1 | Die Engine kennt die echten Head-Höhen. Das 3D-Viewport bleibt unverändert. |
| M2 | 2 + 3 | Ansichten lassen sich (vorerst per Shortcut) umschalten, und senkrechte Bars werden in Front korrekt gezeichnet. |
| M3 | 4 | Fixtures lassen sich in Front und Side verschieben und auswählen. |
| M4 | 5 | Effekte laufen in Front „von oben nach unten“, der Turm-Fall funktioniert. |
| M5 | 6 + 7 | View Cube und Doku. |

Jeder Meilenstein ist für sich lauffähig. Nach M1 sieht das 2D-Canvas gekippte Fixtures noch flach (Stand heute), das ändert sich mit M2.

## Entschiedene Fragen

- **F1 (entschieden: ja):** Wird ein Element (Segment, Texture; Gradient sobald einer seiner Stops ausgewählt ist) aus einer anderen Ansicht fokussiert, wechselt das Canvas automatisch in dessen Ansicht. Nur ein Wechsel des fokussierten Elements schaltet um; danach kann man frei in andere Ansichten schauen. Die bloße Step-Auswahl beim Öffnen des Panels schaltet nicht um.
- **Ansicht pro Element (entschieden, ersetzt „Effekt-Identität“):** Die Ansicht gehört nicht mehr zum Effekt, sondern zu jedem Element (Motion-Segment, Texture, Step-Gradient). Es bleibt ein Effekt pro Fixture und Layer-Slot; ein Effekt kann Elemente verschiedener Ansichten mischen. Ein neues Element übernimmt die aktuelle Canvas-Ansicht und behält sie (Art ändern, Splitten, Kopieren). Ein Gradient, dessen Linie in einer anderen Ansicht neu gezogen wird, wandert in diese Ansicht. Der Start-Snap eines neuen Segments greift nur bei gleicher Ansicht. Anwendungsfall: sechs Türme mit senkrechten Bars, ein Motion-Effekt mit einem Pattern in Top (ein Turm nach dem anderen) in einer Zeile und gleichzeitig einem Travel in Front (unten → oben) in einer anderen Zeile. `collectBoundViews` sammelt die Ansichten aller Elemente (live und in Preset-Zeilen) plus Modifier. In Seitenansichten begrenzen Gesten die Höhe nicht (nur den Boden, v ≤ 0).
- **F3 (entschieden):** Die Höhe ist unbegrenzt und nicht einstellbar, genau wie x/y in der Draufsicht (siehe „Projektionen“). Beim ersten Besuch einer Ansicht macht die Kamera ein Fit auf die Fixtures.

- **F2 (entschieden: Drehgriff in jeder Ansicht):** Der Drehgriff dreht immer um die Achse, die zur Kamera zeigt: in Top der Yaw (wie heute), in Front/Back um die Tiefenachse (y), in Left/Right um die x-Achse. Die neue Lage wird als Rotationsmatrix berechnet und in `rotation` / `tiltX` / `rollZ` zurückzerlegt (`rotateInView` in `app/utils/views/view-faces.ts`). Dabei können sich auch Winkel ändern, die nicht angefasst wurden. Umsetzung: Phase 8.

## Phase 8: Drehen in jeder Ansicht

1. `hit_test_rotation_zone` gilt in allen Ansichten (die Phase-3-Einschränkung auf Top/Bottom entfällt).
2. Der Rotations-Drag in `use-selection.ts` berechnet den Bildschirmwinkel wie heute und setzt pro Fixture `rotateInView(f, face, delta)`. Das Ergebnis geht als ein Undo-Schritt durch den bestehenden Rotations-Command, erweitert um `tiltX` / `rollZ`.
3. Snapping (15°-Schritte mit Shift) gilt für den Bildschirmwinkel, nicht für die gespeicherten Einzelwinkel.

## Konvention: Drehung im Fixture-Rahmen

Alle Fixtures, auch Kind-Fixtures, drehen in derselben Reihenfolge: R = Ryaw · Rtilt · Rroll, also Tilt und Roll im bereits gegierten Fixture-Rahmen (three.js-Euler `'YXZ'`). Das 3D-Viewport hat Kind-Fixtures bisher anders gedreht (Tilt/Roll im Weltrahmen nach dem Yaw). Das wird mit Phase 1 vereinheitlicht.

**Zeilen:** Das erste Segment einer neuen Ansicht kommt automatisch in eine neue Timeline-Zeile über den ganzen Abschnitt und läuft damit gleichzeitig mit den anderen (Zeilen addieren sich). Weitere Segmente derselben Ansicht setzen deren Zeile fort.
