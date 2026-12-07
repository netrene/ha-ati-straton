# Straton logo

The mark combines the LED panel, drawn as a 5 × 5 dot field, with the daily light
curve, drawn as five lit dots: low sunrise, steep climb, plateau, soft fall.

## Construction

Canvas 64 × 64 (`viewBox="0 0 64 64"`). Dot centres on x and y = 8 / 20 / 32 / 44 / 56.

- Unlit dots: radius 3.4, `#43D1E1` at 16 % opacity (on light ground `#0B2530` at 16 %)
- Lit dots: radius 4.6, full opacity

| Position | Role | Dark ground | Light ground |
|---|---|---|---|
| 8, 44 | Sunrise | `#7C5CFF` | `#6B49F0` |
| 20, 32 | Climb | `#3F6BFF` | `#2A55E8` |
| 32, 20 | Plateau | `#E8F4F6` | `#0B2530` |
| 44, 20 | Plateau | `#E8F4F6` | `#0B2530` |
| 56, 32 | Fall | `#43D1E1` | `#1FA9BA` |

Flat only: no gradients, glow, shadows or outlines. Below 32 px use the reduced
marks (`mark-small-32.svg`, `mark-small-24.svg`); the dimmed field would vanish.

## Files

- `mark-color.svg`: primary mark for dark backgrounds
- `mark-light.svg`: mark for light backgrounds
- `icon-dark.svg`, `icon-light.svg`: square icon with background
- `mark-mono-cyan.svg`, `mark-mono-ink.svg`, `mark-inverted.svg`: single-colour marks
- `mark-small-32.svg`, `mark-small-24.svg`: small sizes
- `lockup-dark.svg`, `lockup-light.svg`: mark with the STRATON wordmark

The Home Assistant brand images in `custom_components/ati_straton/brand/` are
rendered from `mark-light.svg` and `mark-color.svg`.
