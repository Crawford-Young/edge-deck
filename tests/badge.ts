import { expect } from 'vitest'

// A `hover` variant in any spelling (`hover:`, `group-hover/x:`, `[&:hover]:`, `has-[:hover]:`),
// not a utility that only has the word in its name.
const HOVER_VARIANT = /hover(\/[\w-]+)?:|:hover(?![a-z0-9-])/

/** The library's hover classes: they match only an element that is itself a link or button. */
const LIBRARY_SCOPE = '[:is(a,button)&]:'

/**
 * A label badge keeps its resting fill under the mouse: it is no control, and neither it nor
 * anything around it restyles on hover. Pass `control` for a badge inside a link or button that
 * restyles its own surface: that one element is left out.
 */
export function expectColourHeld(badge: HTMLElement, control?: Element): void {
  const hovering: string[] = []
  for (let el: HTMLElement | null = badge; el; el = el.parentElement) {
    if (el === control) continue
    const inert = !el.matches('a, button')
    for (const c of el.classList) {
      if (HOVER_VARIANT.test(c) && !(inert && c.startsWith(LIBRARY_SCOPE))) hovering.push(c)
    }
  }
  expect(hovering).toEqual([])
  expect(badge.matches('a, button')).toBe(false)
  if (control) {
    expect(control.matches('a, button')).toBe(true)
    expect(control).not.toBe(badge)
  }
}
