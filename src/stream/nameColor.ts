/**
 * The dark theme's panel surface (`--surface` in @crawfordyoung/ui's `.dark` tokens, 24 24 27):
 * chat names sit on it.
 */
const SURFACE = '#18181B'

/** WCAG AA for body text. */
const MIN_CONTRAST = 4.5

const HEX = /^#[0-9a-f]{6}$/i

/** One `#RRGGBB` channel (at `at`), linearised from sRGB. */
function channel(hex: string, at: number): number {
  const c = parseInt(hex.slice(at, at + 2), 16) / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

/** WCAG relative luminance of a `#RRGGBB` colour. */
function luminance(hex: string): number {
  return 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5)
}

/** WCAG contrast ratio between two `#RRGGBB` colours, 1 to 21, order-free. */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

/**
 * A chatter's name colour when it reads on the dark panel (AA, 4.5:1); undefined, so the
 * name keeps the default foreground, when it is missing, malformed or too dark.
 */
export function readableNameColor(color: string | null): string | undefined {
  if (color === null || !HEX.test(color)) return undefined
  return contrastRatio(color, SURFACE) >= MIN_CONTRAST ? color : undefined
}
