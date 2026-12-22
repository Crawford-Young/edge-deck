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
  mention: false,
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

  it('shows the live chat log once signed in', () => {
    const region = show(state({ chat: [line(1), line(2)] }))
    const log = within(region).getByRole('log', { name: 'Chat messages' })
    expect(within(log).getByText('synthetic line 1')).toBeInTheDocument()
    expect(within(log).getByText('synthetic line 2')).toBeInTheDocument()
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

  it('says which removals Twitch refused, since deleted lines would stay', () => {
    const region = show(
      state({
        refused: [
          { subscription: 'channel.chat.message_delete', reason: 'synthetic a' },
          { subscription: 'channel.chat.clear_user_messages', reason: 'synthetic b' },
          { subscription: 'channel.chat.clear', reason: 'synthetic c' },
        ],
      }),
    )
    expect(within(region).getByText("Message deletes won't show: synthetic a")).toBeInTheDocument()
    expect(within(region).getByText("User clears won't show: synthetic b")).toBeInTheDocument()
    expect(within(region).getByText("Chat clears won't show: synthetic c")).toBeInTheDocument()
  })

  it('keeps chat under a Reconnecting strip while Twitch is unavailable', () => {
    const region = show(state({ auth: UNAVAILABLE, chat: [line(1)] }))
    const strip = within(region).getByRole('status')
    expect(within(strip).getByText('Reconnecting')).toBeInTheDocument()
    expect(within(strip).getByText('synthetic network down')).toBeInTheDocument()
    const log = within(region).getByRole('log', { name: 'Chat messages' })
    expect(within(log).getByText('synthetic line 1')).toBeInTheDocument()
    expect(strip.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(within(region).queryByText('Twitch is unavailable')).toBeNull()
    expectHeightChain(log, region)
  })

  it('keeps the same log through an outage, so its scroll position holds', () => {
    const { rerender } = render(<ChatPanel twitch={state({ chat: [line(1)] })} />)
    const log = screen.getByRole('log')
    expect(screen.queryByText('Reconnecting')).toBeNull()
    rerender(<ChatPanel twitch={state({ auth: UNAVAILABLE, chat: [line(1)] })} />)
    expect(screen.getByText('Reconnecting')).toBeInTheDocument()
    expect(screen.getByRole('log')).toBe(log)
    rerender(<ChatPanel twitch={state({ chat: [line(1)] })} />)
    expect(screen.queryByText('Reconnecting')).toBeNull()
    expect(screen.getByRole('log')).toBe(log)
  })

  it('explains the outage in full when there is no chat to keep', () => {
    const region = show(state({ auth: UNAVAILABLE }))
    expect(within(region).getByText('Twitch is unavailable')).toBeInTheDocument()
    expect(within(region).queryByRole('log')).toBeNull()
  })

  it('says nothing about refusals when there are none', () => {
    const region = show(state({}))
    expect(within(region).queryByText(/won't show/)).toBeNull()
  })

  it('shows the sign-in state instead of the list when not signed in', () => {
    const region = show(state({ auth: { status: 'signed-out' } }))
    expect(within(region).getByRole('button', { name: 'Sign in to Twitch' })).toBeInTheDocument()
    expect(within(region).queryByRole('log')).toBeNull()
  })

  it('shows the checking state while saved tokens validate', () => {
    const region = show(state({ auth: { status: 'checking' } }))
    expect(within(region).getByText('Checking Twitch sign-in…')).toBeInTheDocument()
  })

  it('hands scrolling to the list once signed in: the panel body stops scrolling', () => {
    const region = show(state({}))
    expect(within(region).queryByRole('group', { name: 'Chat' })).toBeNull()
    const list = within(region).getByRole('log', { name: 'Chat messages' })
    // The list's own box, inside the panel body rather than being it.
    expect(list.matches(SCROLL_BOX)).toBe(true)
    expect(list.parentElement?.closest(SCROLL_BOX)).not.toBeNull()
    expectHeightChain(list, region)
  })

  it('keeps the panel body scrolling for the sign-in states', () => {
    const region = show(state({ auth: { status: 'signed-out' } }))
    expect(within(region).getByRole('group', { name: 'Chat' })).toHaveAttribute('tabindex', '0')
  })
})
