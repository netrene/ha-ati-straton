# Handoff: Straton App-Logo (Variante 4a — LED-Raster, Spektrumfarben)

## Overview
Marke und App-Symbol für **Straton**, eine App zur Steuerung von ATI-Straton-LED-Aquarienleuchten
(Tageskurve zeichnen, Master/Slave-Verbund, Sektionen zu Gruppen bündeln, Live-Vorschau).
Das Zeichen leitet sich vom Gerät ab: das Straton-Pro-Panel von unten gesehen — ein 3×3-Raster
aus LEDs. Die drei Spalten tragen die drei Farben, die in der Meerwasseraquaristik zählen:
Violett, Royal Blue, Weiss.

## About the Design Files
Die Dateien in diesem Bundle sind **Design-Referenzen**: das Zeichen liegt als saubere SVG vor,
`Straton Logo.dc.html` ist der Explorations-Canvas (alle Varianten, HTML-Prototyp — kein
Produktionscode). Aufgabe ist es, das Logo in der bestehenden Umgebung der App zu integrieren
(Flutter, React Native, React, SwiftUI …) und die Assets für App-Icon, Splash, Favicon und
Kopfzeile daraus zu erzeugen. Die SVGs sind so gezeichnet, dass sie 1:1 übernommen werden können.

## Fidelity
**High-fidelity.** Geometrie, Radien und Farben sind final. Das Raster ist auf ein 64×64-Feld
konstruiert; jede Ableitung skaliert dieses Feld, statt Werte neu zu erfinden.

## Das Zeichen — Konstruktion
- Zeichenfläche: 64 × 64 (viewBox `0 0 64 64`)
- Neun Kreise, Radius **5**, Mittelpunkte auf x = 17 / 32 / 47 und y = 17 / 32 / 47
- Rasterabstand 15, Randluft 12 bis zur Feldkante (17 − 5)
- Spaltenfarben: links Violett, Mitte Royal Blue, rechts Weiss
- Keine Verläufe, keine Schatten, keine Umrisse

### Farben pro Untergrund
| Spalte | dunkler Grund | heller Grund |
|---|---|---|
| links (x 17) | `#7C5CFF` | `#6B49F0` |
| Mitte (x 32) | `#3F6BFF` | `#2A55E8` |
| rechts (x 47) | `#E8F4F6` | `#0B2530` |

Auf hellem Grund ersetzt das tiefe Blau/Tinte das Weiss — sonst verschwindet die dritte Spalte.

### App-Symbol
- Feld: 64 × 64, Ecke `rx 14` (≈ 22 % — bei iOS liefert das System die Maske, dort das
  Raster auf transparentem/farbigem Feld ohne eigene Rundung exportieren)
- Symbolfläche dunkel: `#0F1F29`; hell: `#F2F6F7`
- Punkte füllen das Feld wie oben; kein zusätzlicher Innenrand

### Kleinstufen (Erkennbarkeit)
- ab 48 px: 3×3, Radius 5 → 5.5
- 32 px und darunter: Reduktion auf **drei Punkte** (`mark-small-3dots.svg`),
  Mittelpunkte x = 15 / 32 / 49, y = 32, Radius 8 (bei 24 px Radius 9, x = 14 / 32 / 50)
- Nie neun Punkte unter 32 px rendern — die Punkte fallen unter 1.5 px.

### Monochrome Fassungen
- `mark-mono-cyan.svg` — alle neun Punkte in der Leitfarbe `#43D1E1` (für Toolbars, Statuszeile)
- `mark-mono-ink.svg` — alle Punkte in `#0B2530` (Druck, Rechnungen, Fax-Grau)
- Invertiert: dunkle Punkte `#08121A` auf Cyan-Fläche `#43D1E1`

## Waagerechte Fassung (Lockup)
- Zeichen links, Schriftzug rechts, vertikal auf Mitte
- Schriftzug: **STRATON** in Versalien, `Space Grotesk` Weight 500,
  Laufweite `0.2em`, keine Kursive
- Verhältnis: Schriftgrösse ≈ 0.65 × Zeichenhöhe (Zeichen 40 px → Text 26 px)
- Abstand Zeichen ↔ Text: 16 px bei Zeichenhöhe 40 px (= 0.4 × Zeichenhöhe)
- Textfarbe dunkel: `#E8F4F6`; hell: `#0B2530`
- Schutzraum rundum: 0.4 × Zeichenhöhe

## Design Tokens
| Token | Wert | Verwendung |
|---|---|---|
| accent | `#43D1E1` | Leitfarbe der App, monochromes Zeichen |
| bg-deep | `#08121A` | App-Hintergrund, invertierte Punkte |
| bg-surface | `#0F1F29` | Symbolfläche dunkel |
| ink | `#0B2530` | Text/Zeichen auf hellem Grund |
| paper | `#F2F6F7` | Symbolfläche hell |
| text-on-dark | `#E8F4F6` | Schriftzug dunkler Grund, dritte Spalte |
| spectrum-violet | `#7C5CFF` / hell `#6B49F0` | Spalte links |
| spectrum-blue | `#3F6BFF` / hell `#2A55E8` | Spalte Mitte |
| group-violet / green / yellow | `#7C5CFF` / `#57B85E` / `#E9C63B` | Gruppen in der App (nicht im Logo 4a) |
| radius-icon | 22 % der Kantenlänge | App-Symbol |
| type-wordmark | Space Grotesk 500, tracking 0.2em, Versalien | Schriftzug |

## Assets in diesem Bundle
- `mark-color.svg` — Zeichen ohne Fläche, Spektrumfarben (Primärfassung)
- `icon-dark.svg` / `icon-light.svg` — App-Symbol mit Fläche und Rundung
- `mark-mono-cyan.svg` / `mark-mono-ink.svg` — einfarbige Fassungen
- `mark-small-3dots.svg` — Kleinfassung ≤ 32 px
- `lockup-dark.svg` / `lockup-light.svg` — waagerechte Fassung mit Schriftzug
  (Text ist als `<text>` gesetzt — für Auslieferung in Pfade wandeln oder Space Grotesk einbetten)
- `Straton Logo.dc.html` — Explorations-Canvas mit allen Varianten (Referenz, kein Produktionscode)

## Umsetzungshinweise
- Nur das SVG ausliefern, keine PNG-Nachzeichnungen; für App-Store-Icons aus `icon-dark.svg`
  in 1024 px rastern.
- Space Grotesk (Google Fonts, Weight 500) mitliefern oder den Schriftzug als Pfade einbetten.
- Keine Effekte ergänzen: kein Glow, kein Schatten, keine Verläufe — das Zeichen ist flach.
- Die Gruppenfarben (Violett/Grün/Gelb) bleiben der Oberfläche vorbehalten; das Logo mischt sie nicht.
