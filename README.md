# 3D-Mold

Android-App, die aus eigenen 3D-Modellen druckbare Gießformen macht – komplett auf dem Gerät,
ohne Konto, ohne Upload, ohne Internet.

Modell öffnen (STL, OBJ, 3MF) → Formtyp wählen → Druckteile als 3MF oder STL speichern oder
direkt an den Slicer teilen.

Die fertige App liegt unter [`dist/3D-Mold-1.0.0.apk`](dist/3D-Mold-1.0.0.apk).

## Funktionen

**Formtypen**

- **Zweiteilige Form** – zwei Hälften mit Passstiften, Einguss mit Trichter und Entlüftungen.
  Wahlweise als Gießkästen für Silikon- oder Gipshälften oder als direkt gedruckte Form
  (optional mit Schraubenlöchern).
- **Hüllform** – dünne Silikonhaut mit gedrucktem Stützmantel, Bodenplatte und Urmodell.
  Braucht deutlich weniger Silikon als ein Block.
- **Offene Form** – einteilig, für Reliefs und Teile mit flacher Rückseite.

**Automatik**

- Trennebene: Achse *und* Position mit dem geringsten Hinterschnitt werden gesucht.
- Hinterschnitt-Analyse mit Prozentwert und Einfärbung der betroffenen Flächen.
- Einguss am höchsten Punkt, Entlüftungen an den Nebengipfeln, Passstifte in den Ecken
  (einer kleiner, damit die Hälften nicht vertauscht werden).
- Lose Kerne werden erkannt und der Hälfte zugeschlagen, die sie tragen kann.
- Entformungsschräge für Gipsformen.
- „Flach auflegen" dreht das Modell auf seine größte Auflagefläche.

**Eigene Modelle**

- Import von STL (binär/ASCII), OBJ und 3MF, auch per „Öffnen mit" oder „Teilen" aus anderen Apps.
- Reparatur undichter Netze: Verschweißen, Normalen ausrichten, Löcher schließen und – wenn
  nichts anderes hilft – Neuaufbau über ein Volumenraster.
- Einheit (mm, cm, m, Zoll), Skalierung auf Wunschmaß, Drehen in 90°-Schritten.

**Ausgabe**

- 3MF (alle Teile in einer Datei) oder STL als ZIP, auf Wunsch bereits in Drucklage.
- Prüfung gegen den Bauraum des Druckers.
- Mengenrechner: Silikon bzw. Gips in ml und g inklusive Reserve und Mischverhältnis,
  Filamentbedarf.
- 3D-Ansicht mit Explosionsdarstellung, Schnitt, Trennebene und Ansicht der Druckteile.
- Deutsch und Englisch.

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
npm test              # Geometrie-Kern
npm run build && npm run test:e2e   # Browser-Test über die ganze App
```

## Installation auf dem Gerät

APK auf das Android-Gerät kopieren und öffnen (Android 8 oder neuer). Android fragt beim
ersten Mal, ob Apps aus dieser Quelle installiert werden dürfen.
