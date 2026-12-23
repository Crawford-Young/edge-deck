import { expect } from 'vitest'

/** A label badge keeps its resting fill under the mouse: it has no other hover class. */
export function expectColourHeld(badge: HTMLElement): void {
  const classes = badge.className.split(/\s+/)
  const held = classes.filter((c) => c.startsWith('bg-')).map((fill) => `hover:${fill}`)
  expect(classes.filter((c) => c.startsWith('hover:') && !held.includes(c))).toEqual([])
}
