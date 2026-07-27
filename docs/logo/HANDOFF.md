# Handoff: Straton App-Logo (Variante 6a — Tageskurve im LED-Punktfeld)

## Overview
Marke und App-Symbol für **Straton**, eine App zur Steuerung von ATI-Straton-LED-Aquarienleuchten:
Tageskurve zeichnen (Stützstellen für Aufgang, Mittagshöhe, Dämmerung, je mit eigenem Spektrum),
Leuchten als Master/Slave verbinden, Sektionen zu Gruppen bündeln, Live-Vorschau ans Gerät.

Das Zeichen legt beide Kernmotive übereinander: das **LED-Panel** als 5×5-Punktfeld und die
**Tageskurve** als Leuchtmuster darin. Fünf Punkte leuchten und beschreiben den Verlauf —
tief, steiler Anstieg, Plateau, weicher Abfall. Das restliche Feld bleibt schwach sichtbar:
Programm auf Hardware.

## About the Design Files
Die SVGs in diesem Bundle sind **produktionsfertige Design-Referenzen** — das Zeichen ist final
gezeichnet und kann 1:1 übernommen werden. `Straton Logo.dc.html` ist der Explorations-Canvas
mit allen bisherigen Varianten (Turn 1–8) und dient nur als Referenz, nicht als Produktionscode.
Aufgabe der Implementierung: das Logo in die bestehende App-Umgebung (Flutter, React Native,
React, SwiftUI …) einsetzen und daraus App-Icon, Splash, Favicon und Kopfzeilen-Lockup erzeugen.

## Fidelity
**High-fidelity.** Geometrie, Radien, Deckkraft und Farben sind final. Alles ist auf ein
64 × 64-Feld konstruiert; Ableitungen skalieren dieses Feld, statt Werte neu zu erfinden.

## Das Zeichen — Konstruktion
Zeichenfläche: 64 × 64 (`viewBox="0 0 64 64"`).

**Punktfeld:** 5 × 5 Raster, Mittelpunkte auf x und y = **8 / 20 / 32 / 44 / 56** (Pitch 12).
- unbeleuchtete Punkte: Radius **3.4**, Farbe Akzent-Cyan `#43D1E1` bei **16 %** Deckkraft
  (auf hellem Grund: `#0B2530` bei 16 %)
- beleuchtete Punkte: Radius **4.6**, volle Deckkraft

**Die fünf leuchtenden Punkte (die Kurve):**
| Position (x, y) | Rolle | dunkler Grund | heller Grund |
|---|---|---|---|
| 8, 44 | Aufgang, tief | `#7C5CFF` Violett | `#6B49F0` |
| 20, 32 | Anstieg | `#3F6BFF` Royal Blue | `#2A55E8` |
| 32, 20 | Plateau links | `#E8F4F6` Weiss | `#0B2530` |
| 44, 20 | Plateau rechts | `#E8F4F6` Weiss | `#0B2530` |
| 56, 32 | Abfall | `#43D1E1` Cyan | `#1FA9BA` |

Auf hellem Grund wird Weiss zu Tinte, sonst verschwinden die Plateau-Punkte.
Kein Verlauf, kein Glow, kein Schatten, keine Umrisse.

### App-Symbol
- Feld 64 × 64, Ecke `rx 14` (≈ 22 %). Bei iOS die Maske dem System überlassen und das
  Zeichen ohne eigene Rundung exportieren.
- Symbolfläche dunkel `#0F1F29`, hell `#F2F6F7`; Punkte wie oben, kein zusätzlicher Innenrand.

### Kleinstufen (Erkennbarkeit)
Das Feld ist unter 48 px nicht mehr lesbar und wird stufenweise fallen gelassen:
- **≥ 48 px:** volles Feld, beleuchtete Punkte r 5, gedämpfte r 3.6 bei 18 %
  (in der 48-px-Fassung entfällt die obere und untere Feldreihe)
- **32 px:** kein Feld, **vier** Punkte r 7 auf der Kurve — (9,46) Violett, (24,26) Royal Blue,
  (40,26) Weiss, (55,46) Cyan → `mark-small-32.svg`
- **24 px:** **drei** Punkte r 8 — (10,48) Violett, (32,24) Weiss, (54,48) Cyan
  → `mark-small-24.svg`
- Nie das 5×5-Feld unter 32 px rendern; die gedämpften Punkte fallen unter 1 px.

### Monochrome Fassungen
- `mark-mono-cyan.svg` — alles `#43D1E1`, Feld bei 28 % (Toolbar, Statuszeile)
- `mark-mono-ink.svg` — alles `#0B2530` (Druck, Graustufen)
- `mark-inverted.svg` — dunkle Punkte `#08121A` auf Cyan-Fläche `#43D1E1`

## Waagerechte Fassung (Lockup)
- Zeichen links, Schriftzug rechts, vertikal zentriert
- Schriftzug **STRATON**, Versalien, `Space Grotesk` Weight 500, Laufweite `0.2em`
- Schriftgrösse ≈ 0.65 × Zeichenhöhe (Zeichen 40 px → Text 26 px)
- Abstand Zeichen ↔ Text = 0.4 × Zeichenhöhe (40 px → 16 px)
- Textfarbe: dunkler Grund `#E8F4F6`, heller Grund `#0B2530`
- Schutzraum rundum: 0.4 × Zeichenhöhe

## Design Tokens
| Token | Wert | Verwendung |
|---|---|---|
| accent | `#43D1E1` | Leitfarbe, Punktfeld, Abfall-Punkt |
| spectrum-violet | `#7C5CFF` / hell `#6B49F0` | Aufgang |
| spectrum-royalblue | `#3F6BFF` / hell `#2A55E8` | Anstieg |
| spectrum-white | `#E8F4F6` / hell `#0B2530` | Plateau |
| bg-deep | `#08121A` | App-Hintergrund, invertierte Punkte |
| bg-surface | `#0F1F29` | Symbolfläche dunkel |
| paper | `#F2F6F7` | Symbolfläche hell |
| ink | `#0B2530` | Text/Zeichen auf hellem Grund |
| field-opacity | 0.16 (mono 0.28) | unbeleuchtete LEDs |
| radius-icon | 22 % der Kantenlänge | App-Symbol |
| type-wordmark | Space Grotesk 500, tracking 0.2em, Versalien | Schriftzug |

Die App-Gruppenfarben (`#7C5CFF` Violett, `#57B85E` Grün, `#E9C63B` Gelb) bleiben der
Oberfläche vorbehalten; das Logo mischt sie nicht.

## Assets in diesem Bundle
- `mark-color.svg` — Primärfassung, ohne Fläche (dunkler Grund)
- `mark-light.svg` — Fassung für hellen Grund, ohne Fläche
- `icon-dark.svg` / `icon-light.svg` — App-Symbol mit Fläche und Rundung
- `mark-mono-cyan.svg` / `mark-mono-ink.svg` / `mark-inverted.svg`
- `mark-small-32.svg` / `mark-small-24.svg` — Kleinstufen
- `lockup-dark.svg` / `lockup-light.svg` — waagerechte Fassung
  (Schriftzug ist `<text>`; für Auslieferung in Pfade wandeln oder Space Grotesk einbetten)
- `Straton Logo.dc.html` — Explorations-Canvas, Referenz

## Umsetzungshinweise
- SVG ausliefern, keine PNG-Nachzeichnungen; App-Store-Icon aus `icon-dark.svg` in 1024 px rastern.
- Space Grotesk (Google Fonts, Weight 500) mitliefern oder Schriftzug als Pfade einbetten.
- Keine Effekte ergänzen — das Zeichen ist flach; die schwachen Punkte sind Deckkraft, kein Blur.
- Wenn die App das Logo animiert: nur die fünf Kurvenpunkte nacheinander aufleuchten lassen
  (Aufgang → Plateau → Abfall), Feld unangetastet.
