# Effekt-Editor: Steps · Motion · Texture (Konzept)

Originales Konzeptdokument (31.10.2026). Entscheidungen, die davon abweichen, stehen in [effect-editor-implementation-plan.md](effect-editor-implementation-plan.md) §1 und haben Vorrang. Wireframes: [effect-editor-wireframes/](effect-editor-wireframes/). UI-Texte in der App sind englisch, auch wenn dieses Dokument deutsche Begriffe nutzt.

## Ziel und Kernmodell

Der Effekt-Editor wird von „Color + Modifiers“ auf drei Ebenen umgebaut: **Steps** (welcher Wert), **Motion** (wo und wann er sichtbar ist) und **Texture** (wie er schwankt). Heute mischt ein einziges Modifier-Panel Profil, Bewegung und Verteilung, und Kombinationen entstehen nur durch manuelles Multiply-Stacking. Das neue Modell macht diese Verknüpfung fest und unsichtbar.

Pro Fixture und Zeitpunkt berechnet sich der Ausgabewert so:

1. **Steps** liefern den Grundwert (Farbe, Farbverlauf, Farbwechsel über die Zeit).
2. **Motion** ist eine Maske von 0 bis 1 über Raum und Zeit. Sie legt fest, wo der Wert sichtbar ist. Ohne Motion ist die Maske überall 1.
3. **Texture** lässt den Wert innerhalb der Maske schwanken (Noise, Funkeln, Strobe). Ohne Texture wird der Wert unverändert durchgereicht.

Die Reihenfolge der Tabs entspricht dieser Signalkette. Abgrenzungsregel für neue Features: Was den Grundwert festlegt, gehört zu Steps. Was festlegt, wo und wann Licht ist, gehört zu Motion. Was darauf schwankt, gehört zu Texture.

Leitprinzipien:

- **Additiv:** Der einfachste Fall (eine Farbe, eine Welle, eine Textur) braucht keine Timeline und keine zusätzlichen Regler. Komplexität erscheint erst, wenn Inhalt sie verlangt.
- **Canvas zuerst:** Räumliches wird auf dem Canvas bearbeitet, Zeitliches in der Timeline, das Panel zeigt nur Eigenschaften des Ausgewählten.
- **Eine Abstraktion für alles:** Alle drei Ebenen nutzen dieselbe Timing-Komponente und dieselbe Element-Logik (auswählen, verschieben, Länge ziehen).
- **Vorschau zeigt immer das Gesamtergebnis:** Tabs filtern das Bearbeiten, nie das Rendering.

## Begriffe

| Begriff | Bedeutung |
| --- | --- |
| Effekt | Das bearbeitete Objekt im Attribut-Panel (heute z. B. „Color · 4 of 4 Fixtures“). Enthält Steps, Motion, Texture. |
| Ebene | Steps, Motion oder Texture. Hat ein eigenes Timing. |
| Element | Ein Step, ein Motion-Segment oder eine Textur. Liegt als Block in der Timeline. |
| Timing | Länge, Versatz, Ablauf (Loop, Ping-Pong, einmal und halten). Gleiche Komponente für alle Ebenen. |
| Abschnitt | Die Zeiteinheit, in der eine Ebene einmal komplett abläuft (= Timing-Länge). |
| Fortschritt | Position innerhalb eines Abschnitts, 0 bis 1. Elemente speichern Start und Ende als Fortschritt. |
| Motion-Segment | Ein Bewegungsabschnitt: Wandern (Pfeil), Ausbreiten (Punkt und Ring), Rotieren, Pattern. |
| Front | Form des Lichts, die sich bewegt: Band quer zur Richtung, Ring oder Spot. |
| Hüllkurve | Was ein einzelnes Fixture erlebt, während die Front vorbeizieht: Anstieg, Halten, Abfall, Pause. Ersetzt die Profil-Presets. |
| Textur-Anker | Woran eine Textur hängt: am Verlauf (Default), an der Front oder fest im Raum. |

Datenmodell: siehe `app/utils/effects/types.ts` und Plan §2.1. Elemente speichern Positionen relativ zur eigenen Ebene. Ändert sich die Länge einer Ebene, skaliert ihr Inhalt mit.

## Layout und Wireframes

Alles Bearbeiten findet im Canvas statt: Die Werkzeuge schweben oben mittig, das Panel mit den drei Tabs schwebt rechts. Der Timeline-Button sitzt unten direkt links neben dem Panel, und die Timeline selbst ist ein Overlay, das vom Panel aus nach links einfährt.

Wireframe 1 (`1-panel-and-timeline.png`, oben): Timeline geschlossen, Motion-Tab aktiv. Der Timeline-Button gehört visuell zum Panel: Er sitzt unten direkt links daneben, auf derselben Unterkante, und verschwindet mit dem Panel, wenn es geschlossen wird. Der Raw/2D/3D-Schalter bleibt unten mittig, solange die Timeline zu ist.

Wireframe 2 (`1-panel-and-timeline.png`, unten): Timeline offen als Overlay, Explosion ausgewählt. Bei offener Timeline verschwindet der Timeline-Button. Die Motion-Gruppe ist aufgeklappt, Steps und Texture sind schmal und ausgegraut. Die ausgewählte Explosion ist auf dem Canvas hervorgehoben, der Rest der Motion bleibt blass sichtbar.

Zieht man die Explosion auf die Welle, statt sie dahinter zu legen, laufen beide gleichzeitig. Die Motion-Gruppe wird dann zweizeilig: die Welle in der ersten Zeile, die Explosion darunter (Regel 24).

## Panel: drei Tabs

Der Segment-Schalter „Steps | Modifiers“ wird zu **Steps | Motion | Texture**. Der Panel-Kopf („Color · 4 of 4 Fixtures“, Schließen) bleibt. Jeder Tab zeigt oben dieselbe Timing-Zeile und darunter nur das, was zum ausgewählten Element gehört.

**Gemeinsam für alle Tabs**

- Timing-Zeile: Länge, Versatz und Ablauf. Es ist dieselbe Komponente wie heute bei „Step length“.
- Element-Leiste: Chips für die Elemente der Ebene plus „+“ (wie heute die Step-Chips „1 2 +“). Ein Klick wählt das Element aus.
- Tab-Beschriftung mit Zähler, sobald mehr als ein Element existiert (z. B. „Motion 2“).
- Leerer Zustand als Anleitung statt „No Modifiers“. Der Text nennt die Geste, mit der man anfängt.

**Steps**

- Wie heute: Step length, Versatz, Fade length, Step-Chips, Farbrad, „Combined“-Kanäle.
- Neu: Ein Step kann statt einer Farbe ein Verlauf sein. Der Verlauf wird auf dem Canvas mit dem Verlaufswerkzeug gezogen, im Panel erscheinen dann die Verlaufsstopps.

**Motion**

- Leer: „Zieh einen Pfeil auf den Canvas, um Bewegung hinzuzufügen.“
- Ausgewähltes Segment: Art (Wandern, Ausbreiten, Rotieren, Pattern), Front, Hüllkurven-Editor mit vier ziehbaren Punkten (Anstieg, Halten, Abfall, Pause) und Wiederholungen, Easing, Stärke, Kanäle.
- Presets setzen Hüllkurve und Ablauf eines Segments als Ganzes. Es gibt keine separaten Profil- oder Bewegungs-Kacheln, Richtung und Ausbreitung werden auf dem Canvas bestimmt.

**Texture**

- Leer: „Füge Noise, Funkeln oder Wave hinzu, um den Wert lebendig zu machen.“
- Ausgewählte Textur: Preset, Parameter der Textur (bei Noise: Frequency, Variation, Coherence, Sync, Hardness), Stärke, Verteilung, Kanäle. Neu gebaut, die bisherige Noise dient nur als inhaltliche Referenz.
- Neu: Anker (am Verlauf, an der Front, im Raum) und ein Stärkeverlauf über die Dauer der Textur.

Beim Tabwechsel bleibt die Auswahl pro Tab erhalten. Kommt man zurück, ist dasselbe Element wieder aktiv.

## Canvas-Verhalten pro Tab

Der aktive Tab bestimmt, was auf dem Canvas anklickbar ist und welche Werkzeuge in der schwebenden Toolbar oben mittig im Canvas erscheinen. Die Toolbar ist keine neue Komponente: Position, Aussehen und Verhalten richten sich nach den bestehenden Ausrichtungstools. Gerendert wird immer der komplette Effekt.

| Tab | Anklickbar | Werkzeuge (Toolbar oben) | Overlays |
| --- | --- | --- | --- |
| Steps | Fixtures (Auswahl wie heute) | Auswahl, Füllen, Verlauf | Verlaufslinie mit Start- und Endpunkt |
| Motion | Nur Motion-Elemente des aktuellen Effekts, Fixtures nicht | Pfeil (Wandern), Punkt (Ausbreiten), Rotieren, Pattern | Startpunkt, Pfeilspitze, Ring-Handle für Reichweite, Easing-Marken entlang des Pfeils |
| Texture | Keine Fixtures; Griffe nur an der gewählten Textur | Noise, Funkeln, Wave hinzufügen | Bei Anker „im Raum“: Bereich der Textur; Pfeil (Noise-Drift, Wave-Richtung) und Zellraster (Unit Cells) der gewählten Textur |

Wireframe 3 (`3-toolbar-per-tab.png`): Toolbar und Klickziele pro Tab. Die Toolbar hat in jedem Tab dieselbe Position und Größe. Nur ihr Inhalt wechselt.

Regeln:

- **Fixtures im Motion- und Texture-Tab:** sichtbar und mit Live-Vorschau, aber nicht auswählbar. Klicks gehen an die Effekt-Elemente.
- **Texture hat kein „Wo“:** Texturen werden zeitlich platziert (Timeline), nicht räumlich. Ausnahme ist der Anker „im Raum“.
- **Werkzeug benutzen = Element anlegen:** Ein Pfeil auf dem Canvas erzeugt ein Wandern-Segment, ein Klick mit dem Punkt-Werkzeug ein Ausbreiten-Segment. Das neue Element wird ausgewählt. Gibt es schon ein Segment, wird das neue hinten an die Motion-Ebene angehängt.
- **Ausgewählt heißt sichtbar:** Ist ein Motion-Segment ausgewählt, egal ob über Canvas, Panel oder Timeline, zeigt der Canvas dessen Glyphe und Handles.
- **Handle ziehen = Live-Vorschau:** wie heute.
- **Eine gemeinsame Auswahl:** Canvas, Panel und Timeline teilen sich dieselbe Auswahl.

## Timeline

Die Timeline ist ein Overlay auf dem Canvas, kein eigener Bereich. Sie ist optional und öffnet sich automatisch erst, wenn eine Ebene mehr als ein Element hat.

**Platz und Layout**

- Die Timeline liegt unten über dem Canvas, von der linken Sidebar bis an das schwebende Panel. Sie fährt vom Panel aus nach links ein und beim Schließen dorthin zurück. Der Canvas wird weder verkleinert noch verschoben.
- Sie überdeckt den Raw/2D/3D-Schalter.
- Hintergrund: gleiche Flächenfarbe wie die Panels, nicht transparent.
- Kopfzeile: Abspielposition in Takt.Beat, Schließen (X). (Play/Pause entfällt, Plan D4.)
- Darunter ein Lineal in Takten und Beats, gekoppelt an die globale BPM.

**Öffnen und Schließen**

- Ist ein Effekt geöffnet, liegt unten im Canvas ein schwebender Button direkt links neben dem schwebenden Panel, auf derselben Unterkante.
- Der Button öffnet die Timeline, das X in ihrer Kopfzeile schließt sie. Bei offener Timeline ist der Button ausgeblendet.

**Spuren**

- Pro Ebene eine Spurgruppe in fester Reihenfolge: Steps, Motion, Texture.
- Eine Spurgruppe erscheint nur, wenn ihre Ebene Inhalt hat, der über den Standard hinausgeht. Eine einzelne feste Farbe erzeugt keine Steps-Spur.
- Die Gruppe des aktiven Tabs ist voll aufgeklappt und farbig. Die anderen Gruppen sind schmal und ausgegraut, bleiben aber sichtbar.
- In der aktiven Gruppe gibt es eine leere „+“-Zeile zum Anlegen weiterer Elemente.
- Darstellung: Steps als Blöcke mit Fade-Rampen, Motion-Segmente als Balken mit Art-Symbol, Texturen als Balken mit eingezeichnetem Stärkeverlauf. Gleichzeitige Elemente einer Ebene stehen in zusätzlichen Zeilen derselben Gruppe.

## Interaktionsregeln

### Zustand

- **Aktiver Tab:** Steps, Motion oder Texture.
- **Auswahl:** genau ein Element (Ebene + Element-ID) oder nichts. Eine einzige Auswahl für Canvas, Panel und Timeline.
- **Gemerkte Auswahl pro Tab.**
- **Timeline:** offen oder zu, dazu pro Effekt ein Merker „manuell geschlossen“ für die laufende Sitzung.
- **Grundgesetz:** Ist ein Element ausgewählt, ist der aktive Tab immer der Tab seiner Ebene.

### Auswählen

1. Klick auf ein Element der aktiven Gruppe in der Timeline: Element wird ausgewählt, Panel zeigt seine Eigenschaften, Canvas seine Handles.
2. Klick auf ein ausgegrautes Element (andere Ebene): In einem Klick Tabwechsel + Auswahl.
3. Klick auf eine Wiederholung (Geisterkopie): Ausgewählt wird das Original (ggf. mit Tabwechsel); Original und Kopien werden hervorgehoben.
4. Klick auf einen Element-Chip im Panel: wie Regel 1.
5. Klick auf ein Effekt-Element im Canvas: wie Regel 1. Anklickbar sind nur Elemente der Ebene des aktiven Tabs.
6. Klick auf eine leere Fläche in Timeline oder Canvas: Auswahl aufheben, Tab bleibt. Im Steps-Tab hebt ein Klick auf leeren Canvas zusätzlich die Fixture-Auswahl auf, wie bisher.
7. Esc: Während eines Ziehvorgangs Abbruch und Wiederherstellung. Sonst Auswahl aufheben. Esc schließt nie Timeline oder Panel.

### Vorschau

8. (entfällt, Plan D4)
9. Element ausgewählt: Der Effekt läuft normal weiter, die Handles des Elements werden eingeblendet.
10. Handle ziehen: Live-Vorschau mit dem gezogenen Wert; Loslassen = ein Undo-Schritt.
11. (entfällt, Plan D4)

### Tabs und Canvas

12. Tab wechseln: gemerkte Auswahl wiederherstellen, Toolbar wechselt, Timeline klappt diese Gruppe auf, Klickbarkeit im Canvas wechselt. Rendering ändert sich nicht.
13. Fixtures sind nur im Steps-Tab auswählbar.
14. Werkzeug wählen: bleibt aktiv, bis es ein Element erzeugt hat; danach zurück auf Auswahl, neues Element ausgewählt.
15. Motion-Werkzeug auf leerer Ebene: Segment füllt den ganzen Abschnitt.
16. Motion-Werkzeug bei vorhandenen Segmenten: Das bisher letzte Segment wird halbiert, das neue bekommt die freie Hälfte. Abschnittslänge bleibt. Startpunkt rastet am Endpunkt des vorherigen Segments ein, wenn man nahe daran beginnt.
17. Textur hinzufügen: deckt den ganzen Abschnitt ab (Plan, abweichend vom Original). Texturen dürfen sich überlappen.

### Timeline öffnen und schließen

18. Automatisch öffnen, wenn eine Ebene von einem auf zwei Elemente wächst, sofern nicht „manuell geschlossen“.
19. Effekt öffnen / Tab wechseln: Hat die Ebene bereits zwei oder mehr Elemente, ist die Timeline offen, sofern nicht „manuell geschlossen“.
20. X schließt und setzt „manuell geschlossen“ für diesen Effekt.
21. Schwebender Button öffnet und löscht den Merker; nur sichtbar, wenn ein Effekt offen und die Timeline zu ist.
22. Nie automatisch schließen.

### Timeline bearbeiten

23. Körper ziehen verschiebt, Kante ziehen ändert Start oder Ende.
24. Gleichzeitige Motion-Segmente bekommen eigene Zeilen und werden mit ihrem Blendmodus übereinandergelegt (Standard: addieren; siehe *Blendmodi*). Leere Zeilen verschwinden. Benachbarte Segmente in einer Zeile teilen sich die Grenze. Lücken bedeuten „kein Licht“; eine Motion-Ebene ohne Segmente bedeutet „überall Licht“.
25. Steps sind lückenlos; die Kante zwischen zwei Steps verschiebt die gemeinsame Grenze.
26. Texturen dürfen frei liegen und sich überlappen; überlappende Texturen werden mit ihrem Blendmodus kombiniert (Standard: multiplizieren).
27. Einrasten: 1/16-Beat-Raster und Anfang/Ende aller Elemente aller Ebenen, mit Hilfslinie. Alt = kein Einrasten.
28. Doppelklick auf leere Stelle der aktiven Gruppe legt dort ein Element an; in ausgegrauten Gruppen wie Regel 2.
29. Entf/Rücktaste löscht das ausgewählte Element; der letzte Step kann nicht gelöscht werden.
30. Undo: jede abgeschlossene Aktion ist ein Schritt; Tabwechsel, Auswahl, Öffnen/Schließen der Timeline nicht.

### Darf nie passieren

- Das Rendering hängt vom aktiven Tab ab.
- Ein ausgewähltes Element gehört nicht zur Ebene des aktiven Tabs.
- Mehr als ein Element ist gleichzeitig ausgewählt.
- Die Timeline öffnet sich automatisch, nachdem der Nutzer sie für diesen Effekt geschlossen hat.
- Die Timeline schließt sich, oder der Tab wechselt, ohne dass der Nutzer geklickt hat.
- Ein Klick auf ein ausgegrautes Element bewirkt nichts oder braucht einen zweiten Klick.
- Ein Element hinzufügen verändert die Länge des Abschnitts.
- Im Motion- oder Texture-Tab wird ein Fixture ausgewählt.
- Die Timeline verschiebt oder verkleinert den Canvas.

## Timing und Wiederholungen

Jede Ebene hat ein eigenes Timing. Die Timeline zeigt die längste Ebene einmal, kürzere Ebenen als Wiederholungen daneben.

- Gesamtlänge der Timeline = längste Ebenenlänge.
- Wiederholungen erscheinen als Geisterkopien: geringere Deckkraft, schraffiert, Wiederholungssymbol am Anfang. Nicht direkt bearbeitbar; Klick wählt das Original.
- Unglatte Verhältnisse (z. B. Steps 3 Takte, Motion 8 Takte): letzte Wiederholung an der Gesamtlänge abgeschnitten, mit Schnittkante.
- Ping-Pong: jede zweite Wiederholung gespiegelt gezeichnet.
- Einmal und halten: letzter Zustand als flache, gestrichelte Fortsetzung bis zum Ende.
- Länge ändern: Timing-Zeile im Panel oder Ziehen am Ende des Originals; Inhalte skalieren mit.
- Versatz verschiebt die Ebene samt Wiederholungen nach rechts; der Bereich davor bleibt leer.

Beispiel (`2-timeline-repetitions.png`): Motion 8 Takte (Welle, dann Explosion), Steps 4 Takte (Blau, dann Pink). Steps erscheinen einmal als Original und einmal als Wiederholung. Das Noise beginnt am Ende der Welle und klingt bis Takt 8 ab.

## Blendmodi

Laufen mehrere Motion-Segmente oder mehrere Texturen gleichzeitig, liegen sie wie Ebenen übereinander: Die obere Timeline-Zeile liegt oben. Jedes Element hat einen Blendmodus, der festlegt, wie es mit allem darunter kombiniert wird.

- Motion: Add (Standard), Union (leuchtet, wo irgendein Segment leuchtet, ohne heller zu werden), Intersect (die anderen Segmente nur dort, wo dieses leuchtet), Subtract (die anderen dunkel, wo dieses leuchtet). Intersect und Subtract wirken auf alles, was gleichzeitig läuft, egal in welcher Zeile.
- Texture: Multiply (Standard), Brighten, Darken, Override.
- Ein neues gleichzeitiges Element kommt oben auf den Stapel (Zeile 0), wie eine neue Ebene.
- Das Panel zeigt „Blend“, sobald die Ebene ein zweites Element hat; läuft das gewählte nur nacheinander mit den anderen, sagt ein Hinweis, dass es in eine eigene Zeile gezogen werden muss.
- Reihenfolge ändern: Element in der Timeline auf eine belegte Zeile ziehen. Nach unten gezogen landet es darunter, nach oben gezogen darüber.
- Motion beginnt bei „kein Licht“, Texturen bei „keine Änderung“; ein Element außerhalb seines Zeitfensters wirkt nicht.

## Motion-Erweiterungen

Alles Räumliche (Richtung, Ursprünge, Radius, Zellgröße/-lage/-drehung) wird auf dem Canvas mit Griffen bearbeitet; Auswahl und Zahlen (Art, Pass, Arme, Anzahl, Formen) stehen in der Seitenleiste. Fehlt ein neues Feld, verhält sich ein Segment wie vorher.

- **Pulse:** eigene Art ohne Raum. Alle Fixtures laufen gleichzeitig durch die Hüllkurve, `repeat`-mal im Segment. Werkzeug „Pulse“ in der Motion-Leiste: ein Klick legt einen Pulse über den ganzen Abschnitt oben auf den Stapel und wählt ihn; kein Glyph auf dem Canvas. Panel: Art, Stärke, Blend, Hüllkurve mit Wiederholung (Vorlagen Blink, Breathe, Flash); kein Easing.
- **Pass** (Travel, Expand, Rotate): Through (wie bisher), Fill (was die Front erreicht, bleibt an bis zum Segmentende), Clear (alles an, die Front schaltet aus). Bei Fill/Clear zeigt die Hüllkurve nur noch die Kantenweichheit („Edge“ = Anteil des Attacks). Rotate mit Fill/Clear ist eine einzelne Umdrehung ab der Startrichtung.
- **Easing-Kurve:** unter „More“ statt der Easing-Auswahl ein zeichenbarer Verlauf (x = Zeit im Segment, y = Lage der Front, nicht monoton: halten, hin und zurück, Stufen). Vorlagen Linear, Ease in/out/in-out, Hold, Ping-pong, Steps; nach Bearbeiten „Custom“.
- **Rotate:** Arms (1–8 gleichmäßig verteilte Strahlen) und Twist (Krümmung mit dem Abstand zur Mitte: Propeller → Spirale), nur bei Pass Through.
- **Expand mit mehreren Ursprüngen:** Alt-Klick auf den Canvas fügt dem gewählten Expand einen Ursprung hinzu, Alt-Klick auf einen Ursprung entfernt ihn, ein Ursprung lässt sich wählen und mit Backspace löschen, Ziehen verschiebt ihn; der Radius-Griff gilt für alle. „Sequence“: Together oder One after another (überlappende Zeitfenster in Erstellungsreihenfolge). „Origin: Random“ zieht pro Durchgang `Count` (1–5) Ursprünge zufällig in der Auswahl, zeitversetzt wie Tropfen; erneutes Wählen von Random mischt neu.
- **Pattern-Formen Voronoi und Hex:** neben Stripes/Checker/Rings/Diamonds/Sectors; die Linie gibt Ursprung und Richtung, der quadratische Griff die Zellgröße. Voronoi hat ein festes, reproduzierbares Zellmuster; Hex nummeriert so, dass „Every 3rd“ die Waben dreifarbig färbt.

## Texture-Erweiterungen

Wie bei Motion: Alles Räumliche (Richtung, Größe, Lage/Größe/Drehung der Zellen) wird auf dem Canvas an der gewählten Textur mit Griffen bearbeitet; Auswahl und Zahlen (Unit, Zellform, Mode, Shape, Rate, Offset) stehen in der Seitenleiste. Fehlt ein neues Feld, verhält sich eine Textur wie vorher.

- **Unit** (jede Art): was sich einen Wert teilt — Pixel (jeder Kopf, wie bisher), Fixture, Group (die Sidebar-Gruppe wie beim Pattern: ein Fixture zählt in seiner direkten Gruppe, ohne Gruppe ist es eine eigene Unit), All (der ganze Effekt, „alles gleichzeitig“), Cells (alle Köpfe einer Zelle; Zellform Squares · Voronoi · Hex in der Seitenleiste, das Raster wird blass gezeichnet: runder Griff verschiebt es, quadratischer Griff setzt Größe und Drehung).
- **Noise:** ein Pfeil an der gewählten Noise (sobald Coherence > 0): seine Länge ist die Größe der Flecken, seine Richtung, wohin sie treiben; „Drift“ (unter More) ist die Geschwindigkeit. Neue Vorlagen Blobs, Fire (steigt nach oben), Mosaic (Cells).
- **Sparkle:** Mode Flash (wie bisher) oder Dropout (Licht ist an und fällt kurz aus). Vorlagen Twinkle, Dropouts, Glitch, Cell flashes.
- **Wave** (bisher Strobe; gespeichert bleibt `strobe`): Shape Hard (an/aus, Flash = Anteil an), Soft (Kosinus), Pump (voll auf dem Schlag, dann abklingend); Offset zwischen den Units None, Random (Amount), Alternate (Nachbarn gegenphasig: Quadrate schachbrettartig, Waben in drei Phasen, Fixtures/Köpfe/Gruppen nach gerader/ungerader Nummer, Voronoi per Zufall), Direction (Phase wächst entlang eines Pfeils: Richtung = wohin die Linien laufen, Länge = Abstand zweier Linien). Vorlagen Strobe, Tremolo, Beat pump, Checker, Scanlines.

## Nicht-Ziele

- Ebenen mit Blendmodi zwischen ganzen Effekten (Blendmodi gibt es nur zwischen Elementen einer Ebene, siehe *Blendmodi*).
- Modulation von Parametern (läuft über Fader).
- Freihand gezeichnete Pfade für Motion.
