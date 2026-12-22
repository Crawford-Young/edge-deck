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

/** The list item holding `user`'s event. */
const rowOf = (list: HTMLElement, user: string) =>
  within(list).getByText(user).closest('li') as HTMLElement

const follows = (a: HTMLElement, b: HTMLElement) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

const KINDS: TwitchEventKind[] = ['follow', 'sub', 'gift', 'resub', 'raid', 'cheer']

describe('EventList', () => {
  it('shows who and what happened for each event', () => {
    const list = show([event(1, 'raid', '42 viewers')])
    const row = rowOf(list, 'viewer_1')
    expect(within(row).getByText('42 viewers')).toBeInTheDocument()
  })

  it('names the kind of each event in text, not only by its icon', () => {
    const want: Record<TwitchEventKind, string> = {
      follow: 'Follow',
      sub: 'New sub',
      gift: 'Gifted subs',
      resub: 'Resub',
      raid: 'Raid',
      cheer: 'Cheer',
    }
    const list = show(KINDS.map((kind, i) => event(i + 1, kind, 'detail')))
    KINDS.forEach((kind, i) => {
      expect(rowOf(list, `viewer_${i + 1}`)).toHaveTextContent(`${want[kind]}:`)
    })
  })

  it('keeps visually hidden text inside its scroller', () => {
    expect(show([event(1)])).toHaveClass('relative')
  })

  it('lists the events as given, newest first', () => {
    const list = show([event(1), event(2), event(3)])
    expect(follows(rowOf(list, 'viewer_1'), rowOf(list, 'viewer_2'))).toBe(true)
    expect(follows(rowOf(list, 'viewer_2'), rowOf(list, 'viewer_3'))).toBe(true)
  })

  it('stamps each event with when it happened', () => {
    const list = show([event(1)])
    const time = rowOf(list, 'viewer_1').querySelector('time')
    expect(time).toHaveAttribute('datetime', new Date(AT - 60_000).toISOString())
  })

  it('marks each kind with its own icon, hidden from screen readers', () => {
    const list = show(KINDS.map((kind, i) => event(i, kind, `synthetic ${kind}`)))
    const icons = KINDS.map((_, i) => {
      const svg = rowOf(list, `viewer_${i}`).querySelector('svg')
      expect(svg).toHaveAttribute('aria-hidden', 'true')
      return svg?.innerHTML
    })
    expect(new Set(icons).size).toBe(KINDS.length)
  })

  it('has rows that cannot be tapped', () => {
    const list = show(KINDS.map((kind, i) => event(i, kind)))
    expect(within(list).queryAllByRole('button')).toHaveLength(0)
    expect(within(list).queryAllByRole('link')).toHaveLength(0)
  })

  it('is a list of the events', () => {
    const list = show([event(1), event(2)])
    const items = within(within(list).getByRole('list')).getAllByRole('listitem')
    expect(items).toHaveLength(2)
  })

  it('says so when there are no events yet', () => {
    const list = show([])
    expect(within(list).getByText('No events yet')).toBeInTheDocument()
    expect(within(list).queryByRole('list')).toBeNull()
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
