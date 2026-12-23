import { badgeVariants } from '@crawfordyoung/ui'
import { describe, expect, it } from 'vitest'
import { expectColourHeld } from './badge'

const element = (tag: string, className: string): HTMLElement => {
  const el = document.createElement(tag)
  el.className = className
  return el
}

/** A library badge, plus `extra` classes. */
const badgeWith = (extra = ''): HTMLElement =>
  element('div', `${badgeVariants({ variant: 'warning' })} ${extra}`)

describe('expectColourHeld', () => {
  it("passes the library's badge, whose hover classes apply only to a link or button", () => {
    const badge = badgeWith()
    expect(badge.className).toContain('[:is(a,button)&]:hover:')
    expect(() => expectColourHeld(badge)).not.toThrow()
  })

  it('passes a class that only has "hover" in its name, on the badge or around it', () => {
    const row = element('div', 'bg-surface-hover')
    const badge = badgeWith('text-hover-muted')
    row.append(badge)
    expect(() => expectColourHeld(badge)).not.toThrow()
  })

  it.each([
    'hover:bg-muted',
    'group-hover:bg-muted',
    'group-hover/row:bg-muted',
    'peer-hover:bg-muted',
    '[&:hover]:bg-muted',
    '[.group:hover_&]:bg-muted',
    'has-[:hover]:bg-muted',
  ])('rejects %s on the badge', (hovering) => {
    expect(() => expectColourHeld(badgeWith(hovering))).toThrow(hovering)
  })

  it.each(['hover:bg-muted', 'group-hover/row:opacity-50', '[&:hover]:bg-muted'])(
    'rejects %s on an ancestor of the badge',
    (hovering) => {
      const row = element('div', hovering)
      const cell = element('span', '')
      const badge = badgeWith()
      row.append(cell)
      cell.append(badge)
      expect(() => expectColourHeld(badge)).toThrow(hovering)
    },
  )

  it.each(['a', 'button'])("rejects the library's scoped hover class on a %s around it", (tag) => {
    const scoped = '[:is(a,button)&]:hover:bg-muted'
    const around = element(tag, scoped)
    const badge = badgeWith()
    around.append(badge)
    expect(() => expectColourHeld(badge)).toThrow(scoped)
  })

  it('leaves out the control it is told the badge sits in, and nothing else', () => {
    const outer = element('div', '')
    const control = element('button', 'hover:bg-muted')
    const badge = badgeWith()
    outer.append(control)
    control.append(badge)
    expect(() => expectColourHeld(badge)).toThrow('hover:bg-muted')
    expect(() => expectColourHeld(badge, control)).not.toThrow()
    outer.className = 'hover:opacity-50'
    expect(() => expectColourHeld(badge, control)).toThrow('hover:opacity-50')
    outer.className = ''
    badge.classList.add('group-hover:bg-muted')
    expect(() => expectColourHeld(badge, control)).toThrow('group-hover:bg-muted')
  })

  it('takes only a link or button as the control', () => {
    const row = element('div', 'hover:bg-muted')
    const badge = badgeWith()
    row.append(badge)
    expect(() => expectColourHeld(badge, row)).toThrow()
  })

  it.each(['a', 'button'])('rejects a badge that is itself a %s', (tag) => {
    expect(() => expectColourHeld(element(tag, ''))).toThrow()
  })
})
