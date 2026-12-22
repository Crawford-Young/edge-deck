/** Fit, cluster and tap-zoom animation length, ms. */
const VIEW_ANIMATION_MS = 300

/**
 * How long a view move animates, ms: 0 (it jumps) when the user prefers reduced motion.
 * Read at each move, so a changed system setting applies to the next one.
 */
export const viewAnimationMs = (): number =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : VIEW_ANIMATION_MS
