import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TwitchEvent, TwitchState } from '../api'
import * as api from '../api'
import { CONFIRM_MS } from './ConfirmButton'
import { EventsPanel } from './EventsPanel'

vi.mock('../api', () => ({ twitchSignIn: vi.fn(), twitchSignOut: vi.fn() }))

const TOUCH = /\b(min-)?h-24\b/

const event = (n: number): TwitchEvent => ({
  id: `e${n}`,
  kind: 'raid',
  user: `viewer_${n}`,
  detail: '',
  atMs: n,
})

const state = (extra: Partial<TwitchState>): TwitchState => ({
  auth: { status: 'signed-in', login: 'synthetic_streamer' },
  chat: [],
  events: [],
  viewers: null,
  refused: [],
  ...extra,
})

const UNAVAILABLE = { status: 'unavailable', message: 'synthetic network down' } as const

const AGAIN = 'Tap again to sign out'

/** Past the 400 ms in which a second tap counts as a bounce. */
const settle = () => act(() => vi.advanceTimersByTime(500))

const signOutTwice = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
  expect(api.twitchSignOut).not.toHaveBeenCalled()
  const confirm = screen.getByRole('button', { name: AGAIN })
  expect(confirm.className).toMatch(TOUCH)
  settle()
  fireEvent.click(confirm)
  expect(api.twitchSignOut).toHaveBeenCalledTimes(1)
}

const show = (twitch: TwitchState) => {
  render(<EventsPanel twitch={twitch} />)
  return screen.getByRole('region', { name: 'Events' })
}

afterEach(() => {
  vi.useRealTimers()
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  vi.mocked(api.twitchSignOut).mockResolvedValue(undefined)
})

/**
 * The list fills its slot and owns any scrolling: every box from the list's
 * root up to the panel either fills its parent or may shrink in a flex column
 * (happy-dom has no layout, so the classes stand in; live QA checks the pixels).
 */
const SCROLL_BOX = '.overflow-hidden, .overflow-y-auto'

const expectHeightChain = (list: HTMLElement, region: HTMLElement) => {
  for (let el = list; el !== region; el = el.parentElement as HTMLElement)
    expect(el.className).toMatch(/\bmin-h-(0|37)\b|\bh-full\b/)
}

describe('EventsPanel', () => {
  it('is the Events region with its heading', () => {
    const region = show(state({}))
    expect(within(region).getByRole('heading', { name: 'Events' })).toBeInTheDocument()
  })

  it('lists the events once signed in', () => {
    const region = show(state({ events: [event(1), event(2)] }))
    const list = within(region).getByRole('group', { name: 'Recent events' })
    expect(within(list).getByText('viewer_1')).toBeInTheDocument()
    expect(within(list).getByText('viewer_2')).toBeInTheDocument()
  })

  it('says which event kinds Twitch refused, by name, and leaves chat to the Chat panel', () => {
    const region = show(
      state({
        refused: [
          { subscription: 'channel.chat.message', reason: 'synthetic chat reason' },
          { subscription: 'channel.follow', reason: 'synthetic missing scope' },
          { subscription: 'channel.subscription.gift', reason: 'HTTP 400' },
          { subscription: 'channel.future.kind', reason: 'synthetic unknown' },
        ],
      }),
    )
    expect(
      within(region).getByText("Follows won't show: synthetic missing scope"),
    ).toBeInTheDocument()
    expect(within(region).getByText("Gift subs won't show: HTTP 400")).toBeInTheDocument()
    expect(
      within(region).getByText("channel.future.kind won't show: synthetic unknown"),
    ).toBeInTheDocument()
    expect(within(region).queryByText(/synthetic chat reason/)).toBeNull()
  })

  it('names subs, resubs, raids and bits plainly', () => {
    const region = show(
      state({
        refused: [
          'channel.subscribe',
          'channel.subscription.message',
          'channel.raid',
          'channel.cheer',
        ].map((subscription) => ({ subscription, reason: 'r' })),
      }),
    )
    for (const label of ['Subs', 'Resubs', 'Raids', 'Bits'])
      expect(within(region).getByText(`${label} won't show: r`)).toBeInTheDocument()
  })

  it('names the signed-in account and signs out with a touch-sized button', () => {
    const region = show(state({}))
    expect(within(region).getByText('synthetic_streamer')).toBeInTheDocument()
    const signOut = within(region).getByRole('button', { name: 'Sign out' })
    expect(signOut.className).toMatch(TOUCH)
    signOutTwice()
  })

  it('shows the device code instead of the list while pending, and signs out with a touch-sized button', () => {
    const region = show(
      state({
        auth: {
          status: 'pending',
          userCode: 'WXYZ-1234',
          verificationUri: 'https://example.test/activate',
          expiresAtMs: 1,
        },
      }),
    )
    expect(within(region).getByText('WXYZ-1234')).toBeInTheDocument()
    expect(within(region).queryByRole('group', { name: 'Recent events' })).toBeNull()
    const signOut = within(region).getByRole('button', { name: 'Sign out' })
    expect(signOut.className).toMatch(TOUCH)
    signOutTwice()
  })

  it('still signs out while Twitch is unavailable, with a touch-sized button', () => {
    const region = show(
      state({ auth: { status: 'unavailable', message: 'synthetic session dropped' } }),
    )
    expect(within(region).getByText('Twitch is unavailable')).toBeInTheDocument()
    const signOut = within(region).getByRole('button', { name: 'Sign out' })
    expect(signOut.className).toMatch(TOUCH)
    signOutTwice()
  })

  it.each([
    { status: 'signed-in', login: 'synthetic_streamer' },
    { status: 'unavailable', message: 'synthetic session dropped' },
    {
      status: 'pending',
      userCode: 'WXYZ-1234',
      verificationUri: 'https://example.test/activate',
      expiresAtMs: 1,
    },
  ] as const)(
    "keeps the sign-out's 4px focus ring inside the clipping panel body while $status",
    (auth) => {
      const region = show(state({ auth }))
      const signOut = within(region).getByRole('button', { name: 'Sign out' })
      const padded = signOut.closest<HTMLElement>('.p-1')
      expect(padded?.closest(SCROLL_BOX)).toBe(signOut.closest(SCROLL_BOX))
      expect(region).toContainElement(padded)
    },
  )

  it.each([
    { status: 'signed-in', login: 'synthetic_streamer' },
    { status: 'unavailable', message: 'synthetic session dropped' },
  ] as const)(
    'shows a rejected sign-out as an alert while $status, and clears it on the next tap',
    async (auth) => {
      vi.mocked(api.twitchSignOut).mockRejectedValueOnce('synthetic refusal')
      const region = show(state({ auth }))
      const tap = async () => {
        fireEvent.click(within(region).getByRole('button', { name: 'Sign out' }))
        settle()
        await act(async () => {
          fireEvent.click(within(region).getByRole('button', { name: AGAIN }))
        })
      }
      await tap()
      const alert = within(region).getByRole('alert')
      expect(alert).toHaveTextContent("Couldn't sign out: synthetic refusal")
      expect(alert).toHaveClass('text-destructive-text')
      await tap()
      expect(within(region).queryByRole('alert')).toBeNull()
    },
  )

  it('keeps events and Sign out under a Reconnecting strip while Twitch is unavailable', () => {
    const region = show(state({ auth: UNAVAILABLE, events: [event(1)] }))
    const strip = within(region).getByRole('status')
    expect(within(strip).getByText('Reconnecting')).toBeInTheDocument()
    expect(within(strip).getByText('synthetic network down')).toBeInTheDocument()
    expect(within(region).getByText('viewer_1')).toBeInTheDocument()
    expect(within(region).queryByText('Twitch is unavailable')).toBeNull()
    expect(within(region).queryByText(/Signed in as/)).toBeNull()
    signOutTwice()
  })

  it('keeps the list, and an armed Sign out, through an outage', () => {
    const { rerender } = render(<EventsPanel twitch={state({ events: [event(1)] })} />)
    const row = screen.getByText('viewer_1')
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    rerender(<EventsPanel twitch={state({ auth: UNAVAILABLE, events: [event(1)] })} />)
    expect(screen.getByText('viewer_1')).toBe(row)
    expect(screen.getByRole('button', { name: AGAIN })).toBeInTheDocument()
    rerender(<EventsPanel twitch={state({ events: [event(1)] })} />)
    expect(screen.getByText('viewer_1')).toBe(row)
    expect(screen.queryByText('Reconnecting')).toBeNull()
  })

  it("leaves chat's refused removals to the Chat panel", () => {
    const region = show(
      state({ refused: [{ subscription: 'channel.chat.clear', reason: 'synthetic reason' }] }),
    )
    expect(within(region).queryByText(/won't show/)).toBeNull()
  })

  it("drops a rejected sign-out's alert once the sign-in state moves on", async () => {
    vi.mocked(api.twitchSignOut).mockRejectedValueOnce('synthetic refusal')
    const unavailable = { status: 'unavailable', message: 'synthetic session dropped' } as const
    const { rerender } = render(<EventsPanel twitch={state({ auth: unavailable })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    settle()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: AGAIN }))
    })
    expect(screen.getByRole('alert')).toBeInTheDocument()
    const pending = {
      status: 'pending',
      userCode: 'WXYZ-1234',
      verificationUri: 'https://example.test/activate',
      expiresAtMs: 1,
    } as const
    rerender(<EventsPanel twitch={state({ auth: pending })} />)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('offers the sign-out again after the store refused it, as its one button', () => {
    const region = show(
      state({ auth: { status: 'sign-out-failed', message: 'synthetic store locked' } }),
    )
    expect(within(region).getByText("Couldn't forget the Twitch sign-in")).toBeInTheDocument()
    expect(within(region).queryByRole('button', { name: 'Sign out' })).toBeNull()
    fireEvent.click(within(region).getByRole('button', { name: 'Try again' }))
    expect(api.twitchSignOut).toHaveBeenCalledTimes(1)
  })

  it.each([
    { status: 'checking' },
    { status: 'not-configured' },
    { status: 'signed-out' },
    { status: 'error', message: 'synthetic network down' },
  ] as const)(
    'has no sign-out while $status: only signed-in, unavailable and pending offer it',
    (auth) => {
      const region = show(state({ auth }))
      expect(within(region).queryByRole('button', { name: 'Sign out' })).toBeNull()
    },
  )

  it('disarms Sign out once the confirm window has passed', () => {
    show(state({}))
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    act(() => vi.advanceTimersByTime(CONFIRM_MS))
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(api.twitchSignOut).not.toHaveBeenCalled()
  })

  it('puts the account and Sign out after the events, scrolling with them', () => {
    show(state({ events: [event(1), event(2)] }))
    const list = screen.getByRole('group', { name: 'Recent events' })
    const signOut = within(list).getByRole('button', { name: 'Sign out' })
    for (const before of ['viewer_2', 'synthetic_streamer'])
      expect(
        within(list).getByText(before).compareDocumentPosition(signOut) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
  })

  it('keeps Sign out with the other events, not the follows, when only follows have come', () => {
    show(state({ events: [{ ...event(1), kind: 'follow' }] }))
    const signOut = screen.getByRole('button', { name: 'Sign out' })
    expect(screen.getByRole('group', { name: 'Recent events' })).toContainElement(signOut)
    const follows = screen.getByRole('group', { name: 'Recent follows' })
    expect(within(follows).getByText('viewer_1')).toBeInTheDocument()
    expect(follows).not.toContainElement(signOut)
  })

  it('scrolls refused feeds with the events, so many of them leave Sign out reachable', () => {
    const refused = ['channel.subscribe', 'channel.subscription.gift', 'channel.raid'].map(
      (subscription) => ({ subscription, reason: 'synthetic reason' }),
    )
    show(state({ refused, events: [event(1)] }))
    const list = screen.getByRole('group', { name: 'Recent events' })
    const signOut = within(list).getByRole('button', { name: 'Sign out' })
    for (const label of ['Subs', 'Gift subs', 'Raids']) {
      const line = within(list).getByText(`${label} won't show: synthetic reason`)
      expect(line.closest(SCROLL_BOX)).toBe(signOut.closest(SCROLL_BOX))
    }
  })

  it('pins a rejected sign-out outside the scroller, so it is never below the fold', async () => {
    vi.mocked(api.twitchSignOut).mockRejectedValueOnce('synthetic refusal')
    const region = show(state({ events: [event(1)] }))
    signOutTwice()
    await act(async () => {})
    const alert = within(region).getByRole('alert')
    expect(alert.closest(SCROLL_BOX)).toBeNull()
  })

  it.each([
    { status: 'signed-in', login: 'synthetic_streamer' },
    { status: 'unavailable', message: 'synthetic session dropped' },
  ] as const)(
    'brings the whole Sign out back into view once a rejection shows while $status',
    async (auth) => {
      const seen: { target: Element; alerted: boolean }[] = []
      const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (
        this: Element,
      ) {
        seen.push({ target: this, alerted: screen.queryByRole('alert') !== null })
      })
      vi.mocked(api.twitchSignOut).mockRejectedValueOnce('synthetic refusal')
      const region = show(state({ auth, events: [event(1)] }))
      signOutTwice()
      expect(seen).toEqual([])
      await act(async () => {})
      // The alert takes its room first, or the scroll would be undone by it.
      expect(seen.map((s) => s.alerted)).toEqual([true])
      expect(seen[0]?.target).toContainElement(
        within(region).getByRole('button', { name: 'Sign out' }),
      )
      expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
      scroll.mockRestore()
    },
  )

  it('hands scrolling to the list once signed in: the panel body stops scrolling', () => {
    const region = show(state({}))
    expect(within(region).queryByRole('group', { name: 'Events' })).toBeNull()
    const list = within(region).getByRole('group', { name: 'Recent events' })
    // The list's own box, inside the panel body rather than being it.
    expect(list.matches(SCROLL_BOX)).toBe(true)
    expect(list.parentElement?.closest(SCROLL_BOX)).not.toBeNull()
    expectHeightChain(list, region)
  })

  it('keeps the panel body scrolling for the sign-in states', () => {
    const region = show(state({ auth: { status: 'signed-out' } }))
    expect(within(region).getByRole('group', { name: 'Events' })).toHaveAttribute('tabindex', '0')
  })
})
