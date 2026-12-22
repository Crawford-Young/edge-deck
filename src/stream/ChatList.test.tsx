import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { TwitchChatMessage } from '../api'
import { ChatList } from './ChatList'

const TOUCH = /\b(min-)?h-24\b/

const line = (n: number, color: string | null = null): TwitchChatMessage => ({
  id: `c${n}`,
  user: `viewer_${n}`,
  color,
  text: `synthetic line ${n}`,
  mention: false,
  atMs: n,
})

const show = (chat: TwitchChatMessage[]) => {
  render(<ChatList chat={chat} />)
  return screen.getByRole('log', { name: 'Chat messages' })
}

/** Stand in for layout happy-dom lacks: a log 900px tall in a 100px window, scrolled to `top`. */
const scrollTo = (log: HTMLElement, top: number) => {
  Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 1000 })
  Object.defineProperty(log, 'clientHeight', { configurable: true, value: 100 })
  Object.defineProperty(log, 'scrollTop', { configurable: true, writable: true, value: top })
  fireEvent.scroll(log)
}

/** The log line saying `text`. */
const lineOf = (log: HTMLElement, text: string) =>
  within(log).getByText(text).closest('li') as HTMLElement

const follows = (a: HTMLElement, b: HTMLElement) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

describe('ChatList', () => {
  it('shows each message as the chatter then what they said, in a live log', () => {
    const log = show([line(1)])
    const name = within(log).getByText('viewer_1')
    const text = within(log).getByText('synthetic line 1')
    expect(follows(name, text)).toBe(true)
  })

  it('keeps the oldest message at the top and the newest at the bottom', () => {
    const log = show([line(1), line(2), line(3)])
    const oldest = within(log).getByText('synthetic line 1')
    const middle = within(log).getByText('synthetic line 2')
    const newest = within(log).getByText('synthetic line 3')
    expect(follows(oldest, middle)).toBe(true)
    expect(follows(middle, newest)).toBe(true)
  })

  it("paints a chatter's name in their colour when it reads on the dark theme", () => {
    const log = show([line(1, '#1E90FF')])
    expect(within(log).getByText('viewer_1')).toHaveStyle({ color: '#1E90FF' })
  })

  it('leaves a name too dark to read, or with no colour, in the default foreground', () => {
    const log = show([line(1, '#0000FF'), line(2)])
    expect(within(log).getByText('viewer_1').style.color).toBe('')
    expect(within(log).getByText('viewer_2').style.color).toBe('')
  })

  it('leaves the message text in the default foreground', () => {
    const log = show([line(1, '#1E90FF')])
    expect(within(log).getByText('synthetic line 1').style.color).toBe('')
  })

  it("sets messages at 26px or more, to read at arm's length", () => {
    const log = show([line(1)])
    // Tailwind's text-3xl is 30px; text-2xl is 24px.
    expect(lineOf(log, 'synthetic line 1').className).toMatch(/\btext-[3-9]xl\b/)
  })

  it('marks a mention with an icon, a bar and words, not by colour alone', () => {
    const log = show([{ ...line(1), mention: true }, line(2)])
    const mention = lineOf(log, 'synthetic line 1')
    expect(within(mention).getByText('Mentions you:')).toHaveClass('sr-only')
    expect(mention.querySelector('svg[aria-hidden=true]')).not.toBeNull()
    expect(mention).toHaveClass('border-l-4', 'border-accent')
  })

  it('leaves every other message unmarked, its text on the same edge', () => {
    const log = show([{ ...line(1), mention: true }, line(2)])
    const plain = lineOf(log, 'synthetic line 2')
    expect(within(plain).queryByText('Mentions you:')).toBeNull()
    expect(plain.querySelector('svg')).toBeNull()
    expect(plain).toHaveClass('border-l-4', 'border-transparent')
  })

  it('says so when there is no chat yet, inside the log new messages will join', () => {
    const log = show([])
    expect(within(log).getByText('No chat yet')).toBeInTheDocument()
  })

  it('sits the empty notice at the top, and messages at the bottom', () => {
    // The library bottom-aligns its content slot; the empty state undoes that.
    const TOP = '[&>[data-slot=live-feed-content]]:mt-0'
    const { rerender } = render(<ChatList chat={[]} />)
    expect(screen.getByRole('log')).toHaveClass(TOP, 'touch-pan-y')
    expect(screen.getByText('No chat yet').closest('[data-slot=live-feed-content]')).not.toBeNull()
    rerender(<ChatList chat={[line(1)]} />)
    expect(screen.getByRole('log')).not.toHaveClass(TOP)
    expect(screen.getByRole('log')).toHaveClass('touch-pan-y')
  })

  it('drops the empty notice once a message arrives', () => {
    const log = show([line(1)])
    expect(within(log).queryByText('No chat yet')).toBeNull()
  })

  it('offers a touch-sized "Back to live" after scrolling up, which returns to the end', () => {
    const log = show([line(1), line(2)])
    expect(screen.queryByRole('button', { name: 'Back to live' })).toBeNull()
    scrollTo(log, 900)
    scrollTo(log, 100)
    const back = screen.getByRole('button', { name: 'Back to live' })
    expect(back.className).toMatch(TOUCH)
    fireEvent.click(back)
    expect(screen.queryByRole('button', { name: 'Back to live' })).toBeNull()
  })

  it('fills its slot, with the log owning the scroll', () => {
    const log = show([line(1)])
    expect(log.className).toMatch(/\boverflow-y-auto\b/)
    const frame = log.parentElement as HTMLElement
    expect(frame.className).toMatch(/\bflex-1\b/)
    expect(frame.className).toMatch(/\bmin-h-0\b/)
  })
})
