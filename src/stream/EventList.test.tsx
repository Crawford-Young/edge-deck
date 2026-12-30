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

  it('holds the follows to one fixed height, so none arriving takes room from a raid', () => {
    const raid = event(100, 'raid')
    const { rerender } = render(<EventList events={[raid]} />)
    const boxes = () => {
      const list = screen.getByRole('group', { name: 'Recent events' })
      return [list, followsLane(), followsLane().parentElement].map((box) => box?.className)
    }
    const before = boxes()
    expect(followsLane().className).toMatch(/(^|\s)h-\d+/)
    expect(followsLane().className).not.toMatch(/\bmax-h-/)
    for (const count of [1, 2, 50]) {
      rerender(<EventList events={[...Array.from({ length: count }, (_, i) => event(i)), raid]} />)
      expect(boxes()).toEqual(before)
    }
    rerender(<EventList events={[event(1)]} />)
    expect(boxes()).toEqual(before)
  })

  it('scrolls the follows on their own, reachable by keyboard', () => {
    show([event(1, 'raid'), event(2)])
    expect(followsLane()).toHaveClass('relative', 'overflow-y-auto', 'touch-pan-y')
    expect(followsLane()).toHaveAttribute('tabindex', '0')
    expect(followsLane()).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-inset')
  })

  it('gives way in the follows, not the list, when the panel is short', () => {
    const list = show([event(1)])
    // Room for the 148px empty line plus Sign out row that ends the list.
    expect(list).toHaveClass('min-h-37')
    expect(followsLane()).toHaveClass('min-h-0')
    expect(followsLane().parentElement).toHaveClass('min-h-0')
    expect(followsLane().parentElement).not.toHaveClass('shrink-0')
  })

  it('says which list is still empty', () => {
    const { rerender } = render(<EventList events={[event(1)]} />)
    const list = screen.getByRole('group', { name: 'Recent events' })
    expect(within(list).getByText('No raids, subs or bits yet')).toBeInTheDocument()
    expect(screen.queryByText('No follows yet')).toBeNull()
    rerender(<EventList events={[event(2, 'raid')]} />)
    expect(screen.queryByText('No raids, subs or bits yet')).toBeNull()
    expect(within(followsLane()).getByText('No follows yet')).toBeInTheDocument()
  })

  it('puts the notice before the events, inside the same scroller', () => {
    render(<EventList events={[event(1, 'raid')]} notice={<p>synthetic notice</p>} />)
    const list = screen.getByRole('group', { name: 'Recent events' })
    const notice = within(list).getByText('synthetic notice')
    expect(follows(notice, row('viewer_1'))).toBe(true)
  })

  it("wraps a resub's message instead of cutting it off", () => {
    const message = `Tier 1, 14 months: ${'a long synthetic message '.repeat(12)}end`
    show([event(1, 'resub', message)])
    const text = within(row('viewer_1')).getByText(/a long synthetic message/)
    expect(text.closest('.whitespace-normal')).toHaveClass('break-words')
  })

  it.each([
    ['Tier 1, 14 months: ', 'תודה רבה על הסטרים!'],
    ['Tier 3, 1 month: ', 'synthetic: with a colon, 2 months: in it'],
    ['Tier Prime, 2 months: ', 'first line\nsecond line'],
  ])("gives a resub's own message its own direction after %j", (prefix, message) => {
    show([event(1, 'resub', prefix + message)])
    const own = row('viewer_1').querySelector('[dir="auto"]') as HTMLElement
    expect(own.textContent).toBe(message)
    expect(own.parentElement?.textContent).toBe(prefix + message)
  })

  it.each<[TwitchEventKind, string]>([
    ['resub', 'Tier 1, 14 months'],
    ['resub', 'synthetic detail: of another shape'],
    ['cheer', 'Tier 1, 14 months: not a resub'],
    ['raid', '42 viewers'],
  ])('leaves a %s detail of %j whole', (kind, detail) => {
    show([event(1, kind, detail)])
    expect(within(row('viewer_1')).getByText(detail)).toBeInTheDocument()
    expect(row('viewer_1').querySelector('[dir="auto"]')).toBeNull()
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

  it('has no list, only the two empty lines, when there are no events yet', () => {
    const list = show([])
    expect(within(list).getByText('No raids, subs or bits yet')).toBeInTheDocument()
    expect(within(followsLane()).getByText('No follows yet')).toBeInTheDocument()
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('fills its slot and owns the scroll, reachable by keyboard', () => {
    const list = show([event(1)])
    expect(list).toHaveAttribute('tabindex', '0')
    expect(list.className).toMatch(/\boverflow-y-auto\b/)
    expect(list.className).toMatch(/\bflex-1\b/)
  })

  it.each(['Recent events', 'Recent follows'])(
    'keeps a transparent outline on %s for forced-colors mode, inside its box',
    (name) => {
      show([event(1)])
      const scroller = screen.getByRole('group', { name })
      expect(scroller).toHaveClass(
        'focus-visible:outline-2',
        'focus-visible:outline-transparent',
        'focus-visible:-outline-offset-2',
      )
      expect(scroller.className).not.toMatch(/outline-(none|hidden)\b/)
    },
  )

  it('draws its focus ring inside its box, where the panel body cannot clip it', () => {
    expect(show([event(1)])).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-inset')
  })
})
