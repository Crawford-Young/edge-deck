import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { TwitchChatMessage, TwitchState } from '../api'
import { ChatPanel } from './ChatPanel'

vi.mock('../api', () => ({ twitchSignIn: vi.fn() }))

const line = (n: number): TwitchChatMessage => ({
  id: `c${n}`,
  user: `viewer_${n}`,
  color: null,
  text: `synthetic line ${n}`,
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

const show = (twitch: TwitchState) => {
  render(<ChatPanel twitch={twitch} />)
  return screen.getByRole('region', { name: 'Chat' })
}

/**
 * The list fills its slot and owns any scrolling: every box from the list's
 * root up to the panel either fills its parent or may shrink in a flex column
 * (happy-dom has no layout, so the classes stand in; live QA checks the pixels).
 */
const SCROLL_BOX = '.overflow-hidden, .overflow-y-auto'

const expectHeightChain = (list: HTMLElement, region: HTMLElement) => {
  for (let el = list; el !== region; el = el.parentElement as HTMLElement)
    expect(el.className).toMatch(/\bmin-h-0\b|\bh-full\b/)
}

describe('ChatPanel', () => {
  it('is the Chat region with its heading', () => {
    const region = show(state({}))
    expect(within(region).getByRole('heading', { name: 'Chat' })).toBeInTheDocument()
  })

  it('stands in for the chat list with a placeholder and the message count once signed in', () => {
    const region = show(state({ chat: [line(1), line(2), line(3)] }))
    expect(within(region).getByText('Chat appears here')).toBeInTheDocument()
    expect(within(region).getByText('3 messages so far')).toBeInTheDocument()
  })

  it('counts one message in the singular', () => {
    const region = show(state({ chat: [line(1)] }))
    expect(within(region).getByText('1 message so far')).toBeInTheDocument()
  })

  it('says why chat is empty when Twitch refused its subscription, and ignores event refusals', () => {
    const region = show(
      state({
        refused: [
          { subscription: 'channel.chat.message', reason: 'synthetic missing scope' },
          { subscription: 'channel.follow', reason: 'synthetic other reason' },
        ],
      }),
    )
    expect(within(region).getByText("Chat won't show: synthetic missing scope")).toBeInTheDocument()
    expect(within(region).queryByText(/synthetic other reason/)).toBeNull()
  })

  it('says nothing about refusals when there are none', () => {
    const region = show(state({}))
    expect(within(region).queryByText(/won't show/)).toBeNull()
  })

  it('shows the sign-in state instead of the list when not signed in', () => {
    const region = show(state({ auth: { status: 'signed-out' } }))
    expect(within(region).getByRole('button', { name: 'Sign in to Twitch' })).toBeInTheDocument()
    expect(within(region).queryByText('Chat appears here')).toBeNull()
  })

  it('shows the checking state while saved tokens validate', () => {
    const region = show(state({ auth: { status: 'checking' } }))
    expect(within(region).getByText('Checking Twitch sign-in…')).toBeInTheDocument()
  })

  it('hands scrolling to the list once signed in: the panel body stops scrolling', () => {
    const region = show(state({}))
    expect(within(region).queryByRole('group', { name: 'Chat' })).toBeNull()
    const list = within(region).getByText('Chat appears here').closest<HTMLElement>(SCROLL_BOX)
    // The list's own box, inside the panel body rather than being it.
    expect(list?.parentElement?.closest(SCROLL_BOX)).not.toBeNull()
    expectHeightChain(list as HTMLElement, region)
  })

  it('keeps the panel body scrolling for the sign-in states', () => {
    const region = show(state({ auth: { status: 'signed-out' } }))
    expect(within(region).getByRole('group', { name: 'Chat' })).toHaveAttribute('tabindex', '0')
  })
})
