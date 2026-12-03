import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TwitchEvent, TwitchState } from '../api'
import * as api from '../api'
import { EventsPanel } from './EventsPanel'

vi.mock('../api', () => ({ twitchSignIn: vi.fn(), twitchSignOut: vi.fn() }))

const TOUCH = /\b(min-)?h-24\b/

const event = (n: number): TwitchEvent => ({
  id: `e${n}`,
  kind: 'follow',
  user: `viewer_${n}`,
  detail: '',
  atMs: n,
})

const state = (extra: Partial<TwitchState>): TwitchState => ({
  auth: { status: 'signed-in', login: 'synthetic_streamer' },
  chat: [],
  events: [],
  viewers: null,
  ...extra,
})

const show = (twitch: TwitchState) => {
  render(<EventsPanel twitch={twitch} />)
  return screen.getByRole('region', { name: 'Events' })
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(api.twitchSignOut).mockResolvedValue(undefined)
})

describe('EventsPanel', () => {
  it('is the Events region with its heading', () => {
    const region = show(state({}))
    expect(within(region).getByRole('heading', { name: 'Events' })).toBeInTheDocument()
  })

  it('stands in for the event list with a placeholder and the event count once signed in', () => {
    const region = show(state({ events: [event(1), event(2)] }))
    expect(within(region).getByText('Events appear here')).toBeInTheDocument()
    expect(within(region).getByText('2 events so far')).toBeInTheDocument()
  })

  it('counts one event in the singular', () => {
    const region = show(state({ events: [event(1)] }))
    expect(within(region).getByText('1 event so far')).toBeInTheDocument()
  })

  it('names the signed-in account and signs out with a touch-sized button', () => {
    const region = show(state({}))
    expect(within(region).getByText('synthetic_streamer')).toBeInTheDocument()
    const signOut = within(region).getByRole('button', { name: 'Sign out' })
    expect(signOut.className).toMatch(TOUCH)
    fireEvent.click(signOut)
    expect(api.twitchSignOut).toHaveBeenCalledTimes(1)
  })

  it('shows the device code instead of the list while pending, with no sign-out', () => {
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
    expect(within(region).queryByText('Events appear here')).toBeNull()
    expect(within(region).queryByRole('button', { name: 'Sign out' })).toBeNull()
  })
})
