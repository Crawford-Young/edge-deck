import { expect } from 'vitest'

/**
 * A label badge keeps its resting fill under the mouse: it is no control, and its only hover
 * classes are the library's, scoped to a badge that is itself a link or button.
 */
export function expectColourHeld(badge: HTMLElement): void {
  const unscoped = badge.className
    .split(/\s+/)
    .filter((c) => c.includes('hover:') && !c.startsWith('[:is(a,button)&]:'))
  expect(unscoped).toEqual([])
  expect(badge.matches('a, button')).toBe(false)
}
