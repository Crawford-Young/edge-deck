import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { focusTerminal, openUrl } from '../api'
import { NeedsYouPanel } from './NeedsYouPanel'
import type { Wait } from './types'

vi.mock('../api', () => ({ focusTerminal: vi.fn(), openUrl: vi.fn() }))

const NOW = new Date(2030, 0, 15, 12, 0, 0).getTime()

const focus = (sessionId: string) => ({
  pid: 4321,
  sessionId,
  kind: 'interactive' as const,
  title: `title ${sessionId}`,
})

const wait = (
  label: string,
  ageSec: number | null,
  waitingFor: string | null = `answer ${label}`,
  withFocus: ReturnType<typeof focus> | null = focus(label),
): Wait => ({
  label,
  waitingFor,
  sinceMs: ageSec === null ? null : NOW - ageSec * 1000,
  focus: withFocus,
  source: 'local',
  url: null,
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  vi.mocked(focusTerminal).mockReset()
  vi.mocked(focusTerminal).mockResolvedValue(undefined)
  vi.mocked(openUrl).mockReset()
  vi.mocked(openUrl).mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('NeedsYouPanel', () => {
  it('is the "Needs you" region with an empty state', () => {
    render(<NeedsYouPanel waits={[]} />)
    const region = screen.getByRole('region', { name: 'Needs you' })
    expect(within(region).getByText('Nothing needs you')).toBeInTheDocument()
  })

  it('says it is loading, not that nothing needs you, while the snapshot loads', () => {
    render(<NeedsYouPanel waits={[]} loading />)
    const region = screen.getByRole('region', { name: 'Needs you' })
    expect(within(region).getByText('Loading…')).toBeInTheDocument()
    expect(within(region).queryByText('Nothing needs you')).toBeNull()
    expect(within(region).queryByText('0')).toBeNull()
  })

  it('says the waits were not read, with no count, after a read that gave nothing', () => {
    render(<NeedsYouPanel waits={[]} unread />)
    const region = screen.getByRole('region', { name: 'Needs you' })
    expect(within(region).getByText('Waits not read')).toBeInTheDocument()
    expect(within(region).queryByText('Nothing needs you')).toBeNull()
    expect(within(region).queryByText('Loading…')).toBeNull()
    expect(within(region).queryByText('0')).toBeNull()
  })

  it('with no rows and the cloud never read, counts nothing and says only local is known', () => {
    render(<NeedsYouPanel waits={[]} cloudUnread />)
    const region = screen.getByRole('region', { name: 'Needs you' })
    expect(within(region).getByText('No local waits · cloud not read')).toBeInTheDocument()
    expect(within(region).queryByText('Nothing needs you')).toBeNull()
    expect(within(region).queryByText('0')).toBeNull()
  })

  it('keeps local rows and their count while the cloud was never read', () => {
    render(<NeedsYouPanel waits={[wait('Planner', 10)]} cloudUnread />)
    const region = screen.getByRole('region', { name: 'Needs you' })
    expect(within(region).getByText('1')).toBeInTheDocument()
    expect(within(region).getByText('Planner')).toBeInTheDocument()
    expect(within(region).queryByText(/not read/)).toBeNull()
  })

  it('shows the number of waits as the count and hides the empty state', () => {
    render(<NeedsYouPanel waits={[wait('Planner', 10), wait('Builder', 20)]} />)
    const region = screen.getByRole('region', { name: 'Needs you' })
    expect(within(region).getByText('2')).toBeInTheDocument()
    expect(within(region).queryByText('Nothing needs you')).toBeNull()
  })

  it('shows label and what it waits for', () => {
    render(<NeedsYouPanel waits={[wait('Planner', 10, 'approve the plan')]} />)
    expect(screen.getByText('Planner')).toBeInTheDocument()
    expect(screen.getByText('approve the plan')).toBeInTheDocument()
  })

  it('shows a placeholder, not null text, for a missing waitingFor or sinceMs', () => {
    const { container } = render(<NeedsYouPanel waits={[wait('Planner', null, null)]} />)
    expect(container.textContent).not.toMatch(/NaN|undefined|null/)
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(1)
  })

  it('lists the longest wait first regardless of input order', () => {
    render(<NeedsYouPanel waits={[wait('Middle', 100), wait('Newest', 5), wait('Oldest', 900)]} />)
    const [oldest, middle, newest] = ['Oldest', 'Middle', 'Newest'].map((n) => screen.getByText(n))
    const follows = (a: Node | undefined, b: Node | undefined) =>
      a && b ? (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 : false
    expect(follows(oldest, middle)).toBe(true)
    expect(follows(middle, newest)).toBe(true)
  })

  it.each([
    ['first', [wait('Unknown', null), wait('Known', 5)]],
    ['last', [wait('Known', 5), wait('Unknown', null)]],
  ])('puts a wait with no start time last when it comes in %s', (_, waits) => {
    render(<NeedsYouPanel waits={waits} />)
    const known = screen.getByText('Known')
    const unknown = screen.getByText('Unknown')
    expect(known.compareDocumentPosition(unknown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('does not mutate the input array order', () => {
    const waits = [wait('Newest', 5), wait('Oldest', 900)]
    render(<NeedsYouPanel waits={waits} />)
    expect(waits.map((w) => w.label)).toEqual(['Newest', 'Oldest'])
  })

  it.each([
    [45, '45s'],
    [185, '3m 05s'],
    [3720, '1h 02m'],
  ])('formats an age of %is as %s', (sec, text) => {
    render(<NeedsYouPanel waits={[wait('Planner', sec)]} />)
    expect(screen.getByText(text)).toBeInTheDocument()
  })

  it('ticks the age each second', () => {
    render(<NeedsYouPanel waits={[wait('Planner', 58)]} />)
    expect(screen.getByText('58s')).toBeInTheDocument()
    act(() => {
      vi.advanceTimersByTime(3_000)
    })
    expect(screen.getByText('1m 01s')).toBeInTheDocument()
  })

  describe('row tap', () => {
    it('makes a row with focus a button named for the agent, at least 96px tall', () => {
      render(<NeedsYouPanel waits={[wait('Planner', 10)]} />)
      const button = screen.getByRole('button', { name: /Planner/ })
      // 96px = Tailwind min-h-24 (happy-dom has no layout; real size is live QA, unverified).
      expect(button.className).toMatch(/\bmin-h-24\b|\bh-24\b|\bmin-h-\[(9[6-9]|[1-9]\d{2,})px\]/)
    })

    it('gives the focus row button a visible keyboard focus ring from library tokens', () => {
      render(<NeedsYouPanel waits={[wait('Planner', 10)]} />)
      const button = screen.getByRole('button', { name: /Planner/ })
      expect(button).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-ring')
      // Rows span the scroller, which would clip a ring drawn outside them.
      expect(button).toHaveClass('focus-visible:ring-inset')
      // Forced-colors mode drops the ring (a box shadow) and paints a transparent outline.
      expect(button).toHaveClass(
        'focus-visible:outline-2',
        'focus-visible:outline-transparent',
        'focus-visible:-outline-offset-2',
      )
      expect(button.className).not.toMatch(/outline-(none|hidden)\b/)
      // transition-colors covers the outline colour: already transparent, so focus fades none in.
      expect(button).toHaveClass('outline-transparent')
    })

    it('calls focusTerminal with the row focus when tapped', () => {
      const f = focus('s-1')
      render(<NeedsYouPanel waits={[wait('Planner', 10, 'approve', f)]} />)
      fireEvent.click(screen.getByRole('button', { name: /Planner/ }))
      expect(focusTerminal).toHaveBeenCalledTimes(1)
      expect(focusTerminal).toHaveBeenCalledWith(f)
    })

    it('focuses the tapped row, not another', () => {
      render(<NeedsYouPanel waits={[wait('Planner', 10), wait('Builder', 20)]} />)
      fireEvent.click(screen.getByRole('button', { name: /Builder/ }))
      expect(focusTerminal).toHaveBeenCalledWith(focus('Builder'))
    })

    it('renders a row with null focus as plain text, not a button, and tapping does nothing', () => {
      render(<NeedsYouPanel waits={[wait('Ghost', 10, 'approve', null)]} />)
      expect(screen.queryByRole('button')).toBeNull()
      fireEvent.click(screen.getByText('Ghost'))
      expect(focusTerminal).not.toHaveBeenCalled()
    })

    it('shows a short inline alert, and does not throw, when focus fails', async () => {
      vi.mocked(focusTerminal).mockRejectedValue('terminal not found')
      render(<NeedsYouPanel waits={[wait('Planner', 10)]} />)
      expect(screen.queryByRole('alert')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /Planner/ }))
      await act(async () => {})
      expect(screen.getByRole('alert')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Planner/ })).toBeInTheDocument()
    })

    it('pins the alert under the scrolling list, so it cannot land below the fold', async () => {
      vi.mocked(focusTerminal).mockRejectedValue('nope')
      render(<NeedsYouPanel waits={[wait('Planner', 10)]} />)
      fireEvent.click(screen.getByRole('button', { name: /Planner/ }))
      await act(async () => {})
      expect(screen.getByRole('group', { name: 'Needs you' })).not.toContainElement(
        screen.getByRole('alert'),
      )
    })

    it.each([
      ['no spaces', 'placeholder_name_with_no_spaces_that_is_far_too_long_for_one_row'],
      ['spaces', 'Placeholder session with a title far too long to fit on one row'],
    ])('truncates a long name with %s to one line, keeping it all readable', (_, label) => {
      render(<NeedsYouPanel waits={[wait(label, 10)]} />)
      const name = screen.getByText(label)
      expect(name).toHaveClass('min-w-0', 'truncate')
      expect(name).not.toHaveClass('wrap-anywhere')
      expect(name.parentElement).toHaveClass('min-w-0')
      // The ellipsis is CSS only: the whole name stays in the row's accessible name.
      expect(screen.getByRole('button')).toHaveAccessibleName(new RegExp(label))
    })

    it('drops the alert once its row is gone', async () => {
      vi.mocked(focusTerminal).mockRejectedValue('nope')
      const { rerender } = render(<NeedsYouPanel waits={[wait('Planner', 10)]} />)
      fireEvent.click(screen.getByRole('button', { name: /Planner/ }))
      await act(async () => {})
      expect(screen.getByRole('alert')).toBeInTheDocument()
      rerender(<NeedsYouPanel waits={[]} />)
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('does not bring the alert back when the same session waits again', async () => {
      vi.mocked(focusTerminal).mockRejectedValue('nope')
      const first = wait('Planner', 10)
      const { rerender } = render(<NeedsYouPanel waits={[first]} />)
      fireEvent.click(screen.getByRole('button', { name: /Planner/ }))
      await act(async () => {})
      rerender(<NeedsYouPanel waits={[]} />)
      rerender(<NeedsYouPanel waits={[first]} />)
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('drops the alert when the tapped row goes and a namesake stays', async () => {
      vi.mocked(focusTerminal).mockRejectedValue('nope')
      const tapped = wait('reviewer', 90)
      const namesake = wait('reviewer', 10)
      const { rerender } = render(<NeedsYouPanel waits={[tapped, namesake]} />)
      // Longest wait first, so the button that says 1m 30s is the tapped one.
      fireEvent.click(screen.getByRole('button', { name: /1m 30s/ }))
      await act(async () => {})
      rerender(<NeedsYouPanel waits={[namesake]} />)
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('wraps a long reason with no spaces', () => {
      render(<NeedsYouPanel waits={[wait('Planner', 10)]} />)
      expect(screen.getByText(/Planner/, { selector: '.text-muted-foreground' })).toHaveClass(
        'wrap-anywhere',
      )
    })

    it('keeps the wait time on one line', () => {
      render(<NeedsYouPanel waits={[wait('Planner', 602)]} />)
      expect(screen.getByText('10m 02s')).toHaveClass('shrink-0', 'whitespace-nowrap')
    })

    it('shows the failure alert for an Error rejection too', async () => {
      vi.mocked(focusTerminal).mockRejectedValue(new Error('no tab'))
      render(<NeedsYouPanel waits={[wait('Planner', 10)]} />)
      fireEvent.click(screen.getByRole('button', { name: /Planner/ }))
      await act(async () => {})
      expect(screen.getByRole('alert')).toBeInTheDocument()
    })

    it('clears the alert after a later tap succeeds', async () => {
      vi.mocked(focusTerminal).mockRejectedValueOnce('nope')
      render(<NeedsYouPanel waits={[wait('Planner', 10)]} />)
      fireEvent.click(screen.getByRole('button', { name: /Planner/ }))
      await act(async () => {})
      expect(screen.getByRole('alert')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /Planner/ }))
      await act(async () => {})
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  describe('cloud rows', () => {
    const PAGE = 'https://claude.ai/code/session_placeholder'
    const cloud = (label: string, ageSec: number, url: string | null = PAGE): Wait => ({
      label,
      waitingFor: `review ${label}`,
      sinceMs: NOW - ageSec * 1000,
      focus: null,
      source: 'cloud',
      url,
    })

    it('lists cloud and local waits together, longest first', () => {
      render(<NeedsYouPanel waits={[wait('Local', 10), cloud('Remote', 90)]} />)
      const region = screen.getByRole('region', { name: 'Needs you' })
      expect(within(region).getByText('2')).toBeInTheDocument()
      const remote = screen.getByText('Remote')
      const local = screen.getByText('Local')
      expect(remote.compareDocumentPosition(local) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('marks a cloud row with a cloud badge, and a local row with none', () => {
      render(<NeedsYouPanel waits={[wait('Local', 10), cloud('Remote', 90)]} />)
      expect(screen.getByRole('button', { name: /Remote/ })).toHaveAccessibleName(/\bcloud\b/)
      expect(screen.getByRole('button', { name: /Local/ })).not.toHaveAccessibleName(/\bcloud\b/)
      expect(screen.getAllByText('cloud')).toHaveLength(1)
    })

    it("opens a cloud row's page when tapped, never a terminal", () => {
      render(<NeedsYouPanel waits={[cloud('Remote', 90)]} />)
      const row = screen.getByRole('button', { name: /Remote/ })
      expect(row.className).toMatch(/\bmin-h-24\b/)
      fireEvent.click(row)
      expect(openUrl).toHaveBeenCalledExactlyOnceWith(PAGE)
      expect(focusTerminal).not.toHaveBeenCalled()
    })

    it('renders a cloud row with no page as plain text, still badged', () => {
      render(<NeedsYouPanel waits={[cloud('Remote', 90, null)]} />)
      expect(screen.queryByRole('button')).toBeNull()
      expect(screen.getByText('cloud')).toBeInTheDocument()
      fireEvent.click(screen.getByText('Remote'))
      expect(openUrl).not.toHaveBeenCalled()
    })

    it('says the page did not open when openUrl rejects, and clears it after a success', async () => {
      vi.mocked(openUrl).mockRejectedValueOnce(new Error('refused'))
      render(<NeedsYouPanel waits={[cloud('Remote', 90)]} />)
      fireEvent.click(screen.getByRole('button', { name: /Remote/ }))
      await act(async () => {})
      expect(screen.getByRole('alert')).toHaveTextContent('Could not open that page')
      fireEvent.click(screen.getByRole('button', { name: /Remote/ }))
      await act(async () => {})
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('says the terminal did not come forward for a failed local tap', async () => {
      vi.mocked(focusTerminal).mockRejectedValueOnce('nope')
      render(<NeedsYouPanel waits={[wait('Planner', 10)]} />)
      fireEvent.click(screen.getByRole('button', { name: /Planner/ }))
      await act(async () => {})
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent('Could not bring that terminal forward')
      expect(alert).toHaveClass('text-destructive-text')
    })
  })
})

describe('NeedsYouPanel affordance', () => {
  const waits = [wait('Tappable', 20), wait('Inert', 10, 'approve', null)]
  const rowOf = (label: string) => screen.getByText(label).closest('li') as HTMLElement

  it('marks only a tappable row with a chevron, hidden from its name', () => {
    render(<NeedsYouPanel waits={waits} />)
    const chevron = rowOf('Tappable').querySelector('svg')
    expect(chevron).toHaveAttribute('aria-hidden', 'true')
    expect(rowOf('Inert').querySelector('svg')).toBeNull()
  })

  it('answers hover and press on a tappable row only', () => {
    render(<NeedsYouPanel waits={waits} />)
    expect(screen.getByRole('button', { name: /Tappable/ })).toHaveClass(
      'hover:bg-surface-raised',
      'active:bg-accent-subtle',
    )
    expect(rowOf('Inert').innerHTML).not.toMatch(/\b(hover|active):/)
  })
})

describe('NeedsYouPanel type', () => {
  it('sets the count in the mono face with tabular figures', () => {
    render(<NeedsYouPanel waits={[wait('Planner', 10), wait('Builder', 20)]} />)
    expect(screen.getByText('2')).toHaveClass('font-mono', 'tabular-nums')
  })
})
