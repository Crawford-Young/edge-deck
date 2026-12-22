import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { TwitchEvent, TwitchEventKind } from '../api'
import { EventList } from './EventList'

const AT = Date.UTC(2026, 0, 2, 3, 4, 5)

const event = (n: number, kind: TwitchEventKind = 'follow', detail = 'followed'): TwitchEvent => ({
  id: `e${n}`,
  kind,
  user: `viewer_${n}`,
  detail,
  atMs: AT - n * 60_000,
})

const show = (events: TwitchEvent[]) => {
  render(<EventList events={events} />)
  return screen.getByRole('group', { name: 'Recent events' })
}

const followsLane = () => screen.getByRole('group', { name: 'Recent follows' })

/** The list item holding `user`'s event. */
const rowOf = (list: HTMLElement, user: string) =>
  within(list).getByText(user).closest('li') as HTMLElement

const follows = (a: HTMLElement, b: HTMLElement) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

/** Every kind that isn't a follow. */
const MAJOR: TwitchEventKind[] = ['raid', 'gift', 'sub', 'resub', 'cheer']

const KIND_TEXT: Record<TwitchEventKind, string> = {
  follow: 'Follow',
  sub: 'New sub',
  gift: 'Gift',
  resub: 'Resub',
  raid: 'Raid',
  cheer: 'Cheer',
}
const KINDS = Object.keys(KIND_TEXT) as TwitchEventKind[]

const row = (user: string) => rowOf(document.body, user)

describe('EventList', () => {
  it('shows who and what happened for each event', () => {
    const list = show([event(1, 'raid', '42 viewers')])
    expect(within(rowOf(list, 'viewer_1')).getByText('42 viewers')).toBeInTheDocument()
  })

  it.each(KINDS)('names a %s in words anyone can see', (kind) => {
    show([event(1, kind, 'synthetic detail')])
    const label = within(row('viewer_1')).getByText(KIND_TEXT[kind])
    expect(label.closest('.sr-only')).toBeNull()
  })

  it('names the kind even when there is no detail', () => {
    show([event(1, 'sub', '')])
    expect(within(row('viewer_1')).getByText('New sub')).toBeInTheDocument()
  })

  it.each(MAJOR)('gives a %s more weight than a follow: larger name, raised row', (kind) => {
    show([event(1, kind), event(2)])
    expect(within(row('viewer_1')).getByText('viewer_1')).toHaveClass('text-2xl')
    expect(within(row('viewer_2')).getByText('viewer_2')).not.toHaveClass('text-2xl')
    const raised = (user: string) => row(user).querySelector('.bg-surface-raised')
    expect(raised('viewer_1')).not.toBeNull()
    expect(raised('viewer_2')).toBeNull()
  })

  it('keeps follows out of the list a raid or gift is in, however many come', () => {
    const burst = Array.from({ length: 50 }, (_, i) => event(i))
    const list = show([...burst, event(50, 'raid'), event(51, 'gift')])
    const items = within(list).getAllByRole('listitem')
    expect(items).toEqual([row('viewer_50'), row('viewer_51')])
    expect(within(followsLane()).getAllByRole('listitem')).toHaveLength(50)
    expect(list).not.toContainElement(followsLane())
  })

  it('bounds the follows, which scroll on their own and never squeeze the list to nothing', () => {
    show([event(1, 'raid'), event(2)])
    expect(followsLane().className).toMatch(/\bmax-h-/)
    expect(followsLane()).toHaveClass('relative', 'overflow-y-auto', 'touch-pan-y')
    expect(followsLane()).toHaveAttribute('tabindex', '0')
    expect(followsLane()).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-inset')
  })

  it('has no follows list without a follow', () => {
    show([event(1, 'raid')])
    expect(screen.queryByRole('group', { name: 'Recent follows' })).toBeNull()
  })

  it('says nothing bigger has come while there are only follows, and gives them more room', () => {
    const { rerender } = render(<EventList events={[event(1)]} />)
    const list = screen.getByRole('group', { name: 'Recent events' })
    expect(within(list).getByText('No raids, subs or bits yet')).toBeInTheDocument()
    expect(screen.queryByText('No events yet')).toBeNull()
    const alone = followsLane().className
    rerender(<EventList events={[event(1), event(2, 'raid')]} />)
    expect(screen.queryByText('No raids, subs or bits yet')).toBeNull()
    expect(followsLane().className).not.toBe(alone)
  })

  it("wraps a resub's message instead of cutting it off", () => {
    const message = `Tier 1, 14 months: ${'a long synthetic message '.repeat(12)}end`
    show([event(1, 'resub', message)])
    expect(within(row('viewer_1')).getByText(message).closest('.whitespace-normal')).toHaveClass(
      'break-words',
    )
  })

  it('keeps visually hidden text inside its scroller', () => {
    expect(show([event(1)])).toHaveClass('relative')
  })

  it.each(['raid', 'follow'] as const)('lists %ss as given, newest first', (kind) => {
    show([event(1, kind), event(2, kind), event(3, kind)])
    expect(follows(row('viewer_1'), row('viewer_2'))).toBe(true)
    expect(follows(row('viewer_2'), row('viewer_3'))).toBe(true)
  })

  it('stamps each event with when it happened', () => {
    show([event(1), event(2, 'raid')])
    for (const n of [1, 2])
      expect(row(`viewer_${n}`).querySelector('time')).toHaveAttribute(
        'datetime',
        new Date(AT - n * 60_000).toISOString(),
      )
  })

  it('marks each kind with its own icon, hidden from screen readers', () => {
    show(KINDS.map((kind, i) => event(i, kind, `synthetic ${kind}`)))
    const icons = KINDS.map((_, i) => {
      const svg = row(`viewer_${i}`).querySelector('svg')
      expect(svg).toHaveAttribute('aria-hidden', 'true')
      return svg?.innerHTML
    })
    expect(new Set(icons).size).toBe(KINDS.length)
  })

  it('has rows that cannot be tapped', () => {
    show(KINDS.map((kind, i) => event(i, kind)))
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryAllByRole('link')).toHaveLength(0)
  })

  it('says so when there are no events yet', () => {
    const list = show([])
    expect(within(list).getByText('No events yet')).toBeInTheDocument()
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('fills its slot and owns the scroll, reachable by keyboard', () => {
    const list = show([event(1)])
    expect(list).toHaveAttribute('tabindex', '0')
    expect(list.className).toMatch(/\boverflow-y-auto\b/)
    expect(list.className).toMatch(/\bflex-1\b/)
    expect(list.className).toMatch(/\bmin-h-0\b/)
  })

  it('draws its focus ring inside its box, where the panel body cannot clip it', () => {
    expect(show([event(1)])).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-inset')
  })
})
