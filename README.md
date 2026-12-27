# 3D-Mold

Android-App, die aus eigenen 3D-Modellen druckbare Gießformen macht – komplett auf dem Gerät,
ohne Konto, ohne Upload, ohne Internet.

Modell öffnen (STL, OBJ, 3MF) → Formtyp wählen → Druckteile als 3MF oder STL speichern oder
direkt an den Slicer teilen.

Die fertige App liegt unter [`dist/3D-Mold-1.4.0.apk`](dist/3D-Mold-1.4.0.apk).

## Funktionen

**Formtypen**

- **Zweiteilige Form** – zwei Hälften mit Passstiften, Einguss mit Trichter und Entlüftungen.
  Wahlweise als Gießkästen für Silikon- oder Gipshälften oder als direkt gedruckte Form
  (optional mit Schraubenlöchern).
- **Form aus 2 bis 9 Teilen** – direkt gedruckt. Alle Nähte laufen durch den Einguss,
  bei 6 und 8 Teilen stehen die Teile wie Tortenstücke darum. Jedes Teil zieht in seiner
  eigenen Richtung nach außen ab; die Hinterschnitt-Analyse rechnet mit genau diesen
  Richtungen, die Passungen sind entsprechend abgeflacht.
- **Form mit Kern** – für Vasen, Töpfe und Becher: zwei Formhälften plus ein gedruckter Kern,
  der den Innenraum freihält und sich nach dem Guss herausziehen lässt.
- **Hüllform** – dünne Silikonhaut mit gedrucktem Stützmantel, Bodenplatte und Urmodell.
  Braucht deutlich weniger Silikon als ein Block. Der Stützmantel ist so gebaut, dass er sich
  immer seitlich abziehen lässt: Hinterschnitte des Modells füllt das Silikon aus. Die
  Bodenplatte führt die Mantelhälften mit Schienen und Anschlägen. Auf Wunsch mit gedruckten
  Klammern.
- **Offene Form** – einteilig, für Reliefs und Teile mit flacher Rückseite; außen eckig oder
  rund (rund spart Material). Im Gießkasten steht auf Wunsch das Gussvolumen in ml.

**Für starre Formen**

- **Hinterschnitte füllen**: das Gussteil wird so weit aufgefüllt, dass es garantiert aus der
  starren Form kommt – mit einstellbarer Entformungsschräge. Die App nennt den Volumenzuwachs.
- **Gummibandnuten** rund um die Form, mit Angabe der nötigen Bandlänge.
- **Hebelkerben** an den Nähten gedruckter Formen: ein flacher Schraubendreher drückt die
  Teile nach dem Aushärten auseinander.

**Mehr aus einem Guss**

- **Mehrere Kopien** des Modells in einer Form (Raster bis 8 × 8), jede mit eigenem Einguss.
- **Schwindmaß** für Gießkeramik und Metall: das Modell wird passend vergrößert.
- **Dochtkanal** für Kerzen.
- **Schritt-für-Schritt-Anleitung** passend zur gewählten Form (Drucken, Abdichten, Gießen,
  Entformen, Fehlerbilder), dazu fünf Beispielmodelle zum Ausprobieren.

**Automatik**

- Trennebene: Achse *und* Position mit dem geringsten Hinterschnitt werden gesucht.
- Hinterschnitt-Analyse mit Prozentwert und Einfärbung der betroffenen Flächen.
- Einguss mitten auf der höchsten Fläche, Entlüftungen an den Nebengipfeln, Passstifte in den
  Ecken (einer kleiner, damit die Hälften nicht vertauscht werden). Bei mehreren getrennten
  Körpern bekommt jeder seinen eigenen Einguss.
- Starre Formen (direkt gedruckt, Gips) bekommen bei waagrechter Naht einen geraden Einguss
  ohne Trichter, damit sich die obere Hälfte vom ausgehärteten Guss abheben lässt.
- Lose Kerne werden erkannt und der Hälfte zugeschlagen, die sie tragen kann.
- Entformungsschräge für Gipsformen.
- „Flach auflegen" dreht das Modell auf seine größte Auflagefläche.

**Eigene Modelle**

- Import von STL (binär/ASCII), OBJ und 3MF, auch per „Öffnen mit" oder „Teilen" aus anderen Apps.
- Reparatur undichter Netze: Verschweißen, Normalen ausrichten, Löcher schließen und – wenn
  nichts anderes hilft – Neuaufbau über ein Volumenraster.
- Einheit (mm, cm, m, Zoll), Skalierung auf Wunschmaß, Drehen um beliebige Winkel.

**Ausgabe**

- 3MF (alle Teile in einer Datei) oder STL als ZIP, auf Wunsch bereits in Drucklage und in
  Reihen angeordnet, die auf das Druckbett passen.
- Prüfung gegen den Bauraum des Druckers.
- Mengenrechner: Silikon bzw. Gips in ml und g inklusive Reserve und Mischverhältnis,
  Filamentbedarf.
- 3D-Ansicht mit Explosionsdarstellung, Schnitt, Trennebene und Ansicht der Druckteile.
- Deutsch und Englisch.
- Baut Android die App im Hintergrund neu auf, kommt sie mit Modell, Lage und Einstellungen
  zurück.

## Aufbau

```
web/        Web-App (Vite, three.js, manifold-3d als WebAssembly)
  src/core/   Geometrie-Kern: Import, Reparatur, Offsetflächen, Formtypen, Export
  src/        Oberfläche, 3D-Ansicht, Worker, Android-Brücke
  test/       Kern-Tests (Node) und Browser-Test (Playwright)
android/    Android-Hülle (Kotlin, WebView), lädt die Web-App aus den App-Assets
dist/       fertige APK
```

Die gesamte Geometrie läuft in einem Web Worker. Derselbe Kern läuft unter Node, deshalb
lassen sich alle Formtypen ohne Gerät testen.

## Bauen

Voraussetzungen: Node 20+, JDK 17+, Android SDK (Plattform 36, Build-Tools 36).

```bash
./build.sh            # Web-App bauen, in die Android-Assets kopieren, APK nach dist/
./build.sh --test     # vorher die Kern-Tests laufen lassen
```

Signiert wird mit `android/keystore/debug.keystore`. Der Schlüssel liegt bewusst nicht im
Repository; fehlt er, legt das Build-Skript einen neuen an. Android installiert eine neue
Version nur dann über eine alte, wenn beide mit demselben Schlüssel signiert sind – den Ordner
`android/keystore/` also aufbewahren (oder die alte App vor der Installation entfernen). Für
eine Veröffentlichung im Play Store einen eigenen Schlüssel eintragen
(`android/app/build.gradle.kts`, `signingConfigs`).

## Entwickeln und Testen

```bash
cd web
npm ci
npm run dev           # Web-App im Browser
npm test              # Geometrie-Kern und Entform-Prüfungen
npm run build && npm run test:e2e   # Browser-Test über die ganze App
npm run test:apk      # Web-Teil genau so, wie er in der fertigen APK steckt
```

`test/validity.test.mjs` prüft die erzeugten Formen physikalisch: Teile überschneiden sich
nicht, der Hohlraum ist dicht bis auf Einguss und Entlüftung, und jedes starre Teil lässt sich
in seiner Zugrichtung abziehen, ohne an Guss, Silikon, Bodenplatte oder der anderen Hälfte
hängen zu bleiben.

`test/fill.test.mjs`, `test/multi.test.mjs` und `test/core.test.mjs` tun dasselbe für gefüllte
Hinterschnitte, Formen aus drei bis neun Teilen und Formen mit Kern: jedes Teil wird in seiner
Zugrichtung verschoben und darf dabei nirgends anstoßen.

## Installation auf dem Gerät

APK auf das Android-Gerät kopieren und öffnen (Android 8 oder neuer). Android fragt beim
ersten Mal, ob Apps aus dieser Quelle installiert werden dürfen.
