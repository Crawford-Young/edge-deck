import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetFlow } from '../../tests/xyflow-mock'
import { AgentsPanel } from './AgentsPanel'
import { DENSE_NODE_COUNT, webCounts } from './graph/rules'
import type { CloudData, CloudIsland, GraphAgent, Island } from './types'

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  ...(await import('../../tests/xyflow-mock')),
}))

vi.mock('../api', () => ({ focusTerminal: vi.fn(), openUrl: vi.fn() }))

const NOW = new Date(2030, 0, 15, 12, 0, 0).getTime()

const island = (sessionId: string, states: GraphAgent['state'][], depthOf = 0): Island => {
  const agents: GraphAgent[] = states.map((state, i) => ({
    id: i + 1,
    parent: i === 0 ? null : 1,
    kind: i === 0 ? 'orchestrator' : 'subagent',
    role: `role-${sessionId}-${i + 1}`,
    chargeKey: null,
    name: null,
    state,
    costUsd: null,
    contextPct: null,
    depth: i === 0 ? 0 : i === 1 ? depthOf : 1,
    focus: { pid: i + 1, sessionId: `uuid-${i + 1}`, title: `t${i + 1}`, kind: 'interactive' },
  }))
  return {
    sessionId,
    startedAtMs: null,
    sessionCostUsd: null,
    agents,
    edges: agents.slice(1).map((a) => ({ parent: 1, child: a.id, kind: 'spawn' })),
  }
}

const cloudIsland: CloudIsland = {
  sessionId: 'cloud-1',
  nodes: [
    // Director opens a page, so it is a button; Worker has none, so it is a plain group.
    {
      id: 1,
      title: 'Director',
      status: 'working',
      model: null,
      url: 'https://claude.ai/code/session_placeholder',
      depth: 0,
    },
    { id: 2, title: 'Worker', status: 'blocked', model: null, url: null, depth: 1 },
  ],
  edges: [{ parent: 1, child: 2 }],
}

const cloud = (over: Partial<CloudData> = {}): CloudData => ({
  status: 'ok',
  reason: null,
  writtenAtMs: NOW - 60_000,
  liveCloud: 2,
  islands: [cloudIsland],
  ...over,
})

const OFF = cloud({ status: 'off', writtenAtMs: null, liveCloud: 0, islands: [] })

const tab = (name: 'Cloud' | 'Local') => screen.getByRole('radio', { name })

const region = () => screen.getByRole('region', { name: 'Agents' })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  resetFlow()
})

afterEach(() => {
  vi.useRealTimers()
})

/** The note is one paragraph built of parts: match its whole text. */
const line = (text: string) => (_: string, el: Element | null) =>
  el?.tagName === 'P' && el.textContent === text

describe('AgentsPanel tabs', () => {
  it('has a Cloud | Local switch in its header with Cloud selected at start', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={cloud()} />)
    const group = within(region()).getByRole('radiogroup', { name: 'Agents shown' })
    expect(
      within(group)
        .getAllByRole('radio')
        .map((r) => r.textContent),
    ).toEqual(['Cloud', 'Local'])
    expect(tab('Cloud')).toBeChecked()
    expect(tab('Local')).not.toBeChecked()
  })

  it('says Local is loading, not that no agents run, while the snapshot loads', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={OFF} loading />)
    fireEvent.click(tab('Local'))
    expect(within(region()).getByText('Loading…')).toBeInTheDocument()
    expect(within(region()).queryByText('No agents running')).toBeNull()
    fireEvent.click(tab('Cloud'))
    expect(within(region()).getByText('Reading the cloud roster…')).toBeInTheDocument()
  })

  it('shows no count on either tab while the snapshot loads', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={OFF} loading />)
    expect(within(region()).queryByText('0')).toBeNull()
    fireEvent.click(tab('Local'))
    expect(within(region()).queryByText('0')).toBeNull()
  })

  it('says both tabs were not read, with no count, after a read that gave nothing', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={OFF} unread />)
    expect(tab('Cloud')).toBeChecked()
    expect(within(region()).getByText('Cloud roster not read')).toBeInTheDocument()
    expect(within(region()).queryByText('Reading the cloud roster…')).toBeNull()
    expect(within(region()).queryByText('0')).toBeNull()
    fireEvent.click(tab('Local'))
    expect(within(region()).getByText('Local agents not read')).toBeInTheDocument()
    expect(within(region()).queryByText('No agents running')).toBeNull()
    expect(within(region()).queryByText('Loading…')).toBeNull()
    expect(within(region()).queryByText('0')).toBeNull()
  })

  it.each([
    ['off', OFF],
    ['unavailable with no good read', cloud({ ...OFF, status: 'unavailable', reason: 'no gh' })],
  ])('shows no cloud count while the roster was never read (%s)', (_, roster) => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={roster} />)
    fireEvent.click(tab('Cloud'))
    expect(within(region()).queryByText('0')).toBeNull()
    fireEvent.click(tab('Local'))
    expect(within(region()).getByText('0')).toBeInTheDocument()
  })

  it('keeps the cloud count of the last good roster while unavailable', () => {
    const roster = cloud({ status: 'unavailable', reason: 'no gh', liveCloud: 0, islands: [] })
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={roster} />)
    fireEvent.click(tab('Cloud'))
    expect(within(region()).getByText('0')).toBeInTheDocument()
  })

  it('makes both tabs 96px touch targets', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={cloud()} />)
    // 96px = Tailwind h-24 / min-w-24 (happy-dom has no layout; real size is live QA).
    for (const name of ['Cloud', 'Local'] as const) {
      expect(tab(name)).toHaveClass('h-24', 'min-w-24')
    }
  })

  it('switches to Local and back, and a re-tap keeps the shown tab', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={cloud()} />)
    fireEvent.click(tab('Local'))
    expect(tab('Local')).toBeChecked()
    fireEvent.click(tab('Local'))
    expect(tab('Local')).toBeChecked()
    fireEvent.click(tab('Cloud'))
    expect(tab('Cloud')).toBeChecked()
  })

  it('has the group itself cancel a re-tap, so no empty selection reaches the panel', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={cloud()} />)
    // fireEvent returns false when the click's default was prevented.
    expect(fireEvent.click(tab('Cloud'))).toBe(false)
  })

  it('fills the checked tab with the system highlight in forced colours', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={cloud()} />)
    expect(tab('Cloud')).toHaveClass(
      'forced-colors:aria-checked:bg-[color:Highlight]',
      'forced-colors:aria-checked:text-[color:HighlightText]',
    )
  })

  it("sits in the canvas's top band, which every fit keeps clear, not in the title row", () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={cloud()} />)
    const group = screen.getByRole('radiogroup', { name: 'Agents shown' })
    const titleRow = screen.getByRole('heading', { name: 'Agents' }).parentElement
    expect(titleRow).not.toContainElement(group)
    expect(group.closest('[data-pane]')).toBeNull()
    expect(group.parentElement).toHaveClass('absolute', 'top-0', 'left-0')
    // Room for the switch's 4px focus ring: the panel body clips at the band's edge.
    expect(group.parentElement).toHaveClass('p-1')
  })

  it('paints and hit-tests only the shown web: the hidden one is inert, hidden and beneath', () => {
    const { container } = render(
      <AgentsPanel islands={[island('a', ['working'])]} liveAgents={1} cloud={cloud()} />,
    )
    const pane = (name: string) => {
      const el = container.querySelector<HTMLElement>(`[data-pane="${name}"]`)
      if (!el) throw new Error(`no ${name} pane`)
      return el
    }
    const expectHidden = (el: HTMLElement) => {
      // React Flow sets visibility:visible on every measured node, so visibility:hidden on a
      // wrapper never hides them; opacity does, and inert drops taps, focus and the a11y tree.
      expect(el).toHaveClass('opacity-0')
      expect(el).toHaveAttribute('inert')
      expect(el).toHaveAttribute('aria-hidden', 'true')
    }
    const expectShown = (el: HTMLElement) => {
      expect(el).not.toHaveClass('opacity-0')
      expect(el).not.toHaveAttribute('inert')
      expect(el).not.toHaveAttribute('aria-hidden')
    }
    expectShown(pane('cloud'))
    expectHidden(pane('local'))
    expect(Number(pane('cloud').style.zIndex)).toBeGreaterThan(Number(pane('local').style.zIndex))
    fireEvent.click(tab('Local'))
    expectShown(pane('local'))
    expectHidden(pane('cloud'))
    expect(Number(pane('local').style.zIndex)).toBeGreaterThan(Number(pane('cloud').style.zIndex))
  })

  it("shows the cloud web on Cloud and today's local web on Local", () => {
    render(<AgentsPanel islands={[island('a', ['working'])]} liveAgents={1} cloud={cloud()} />)
    expect(screen.getByRole('button', { name: /^Director/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /^role-a-1/ })).toBeNull()
    fireEvent.click(tab('Local'))
    expect(screen.getByRole('button', { name: /^role-a-1/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Director/ })).toBeNull()
  })

  it('keeps both webs mounted, so switching never loses either fitted view', () => {
    render(<AgentsPanel islands={[island('a', ['working'])]} liveAgents={1} cloud={cloud()} />)
    expect(within(region()).getAllByTestId('flow')).toHaveLength(2)
    fireEvent.click(tab('Local'))
    expect(within(region()).getAllByTestId('flow')).toHaveLength(2)
    fireEvent.click(tab('Cloud'))
    expect(within(region()).getAllByTestId('flow')).toHaveLength(2)
  })

  it('counts the shown tab: live cloud sessions on Cloud, live local agents on Local', () => {
    render(<AgentsPanel islands={[]} liveAgents={7} cloud={cloud({ liveCloud: 3 })} />)
    expect(within(region()).getByText('3')).toBeInTheDocument()
    expect(within(region()).queryByText('7')).toBeNull()
    fireEvent.click(tab('Local'))
    expect(within(region()).getByText('7')).toBeInTheDocument()
    expect(within(region()).queryByText('3')).toBeNull()
  })
})

describe('AgentsPanel cloud roster states', () => {
  it('says the roster is being read before the first read', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={OFF} />)
    expect(within(region()).getByText('Reading the cloud roster…')).toBeVisible()
    expect(tab('Cloud')).toBeChecked()
  })

  it('says there are no cloud sessions for an empty roster', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={cloud({ islands: [] })} />)
    expect(within(region()).getByText('No cloud sessions')).toBeVisible()
  })

  it('draws an ok roster with no note', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={cloud()} />)
    expect(within(region()).queryByText(/Roster from|unavailable|Reading/)).toBeNull()
  })

  it('marks a stale roster with its age and still draws it', () => {
    const stale = cloud({ status: 'stale', writtenAtMs: NOW - 45 * 60_000 })
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={stale} />)
    expect(within(region()).getByText(line('Roster from 45m 00s ago'))).toBeVisible()
    expect(screen.getByRole('button', { name: /^Director/ })).toBeVisible()
  })

  it('marks a stale roster with no write time as stale', () => {
    render(
      <AgentsPanel
        islands={[]}
        liveAgents={0}
        cloud={cloud({ status: 'stale', writtenAtMs: null })}
      />,
    )
    expect(within(region()).getByText('Roster is stale')).toBeInTheDocument()
  })

  it('says why the roster is unavailable in one line, and opens on Local instead', () => {
    const down = cloud({
      status: 'unavailable',
      reason: 'gh is signed out',
      writtenAtMs: null,
      islands: [],
    })
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={down} />)
    expect(tab('Local')).toBeChecked()
    fireEvent.click(tab('Cloud'))
    expect(
      within(region()).getByText(line('Cloud roster unavailable: gh is signed out')),
    ).toBeVisible()
  })

  it('says the roster is unavailable without a reason', () => {
    const down = cloud({ status: 'unavailable', reason: null, writtenAtMs: null, islands: [] })
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={down} />)
    fireEvent.click(tab('Cloud'))
    expect(within(region()).getByText('Cloud roster unavailable')).toBeVisible()
  })

  it('keeps the last good roster’s age beside the reason after a failed read', () => {
    const down = cloud({
      status: 'unavailable',
      reason: 'gh is signed out',
      writtenAtMs: NOW - 45 * 60_000,
    })
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={down} />)
    fireEvent.click(tab('Cloud'))
    expect(
      within(region()).getByText(
        line('Cloud roster unavailable: gh is signed out · roster from 45m 00s ago'),
      ),
    ).toBeVisible()
  })

  it('keeps the age without a reason too', () => {
    const down = cloud({ status: 'unavailable', reason: null, writtenAtMs: NOW - 90_000 })
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={down} />)
    fireEvent.click(tab('Cloud'))
    expect(
      within(region()).getByText(line('Cloud roster unavailable · roster from 1m 30s ago')),
    ).toBeVisible()
  })

  it('keeps the status line to one line, truncated, with no tooltip, clear of Re-fit', () => {
    const reason = 'a very long reason '.repeat(20).trim()
    const down = cloud({ status: 'unavailable', reason, writtenAtMs: null, islands: [] })
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={down} />)
    fireEvent.click(tab('Cloud'))
    const cut = within(region()).getByText(reason)
    expect(cut).toHaveClass('truncate', 'min-w-0')
    expect(cut).not.toHaveAttribute('title')
    expect(cut.parentElement).toHaveTextContent(`Cloud roster unavailable: ${reason}`)
    expect(cut.parentElement).toHaveClass('flex', 'min-w-0')
    expect(cut.parentElement).not.toHaveAttribute('title')
    // The band ends 128px from the right: Re-fit is 96px plus React Flow's 15px panel margin.
    expect(cut.parentElement?.parentElement).toHaveClass('right-32')
  })

  it('stays on Cloud when the roster was fine at open and fails later, saying why', () => {
    const { rerender } = render(<AgentsPanel islands={[]} liveAgents={0} cloud={OFF} />)
    rerender(<AgentsPanel islands={[]} liveAgents={0} cloud={cloud()} />)
    expect(tab('Cloud')).toBeChecked()
    rerender(
      <AgentsPanel
        islands={[]}
        liveAgents={0}
        cloud={cloud({ status: 'unavailable', reason: 'gh missing', writtenAtMs: null })}
      />,
    )
    expect(tab('Cloud')).toBeChecked()
    expect(within(region()).getByText(line('Cloud roster unavailable: gh missing'))).toBeVisible()
  })

  it('stays on Cloud when the first read is stale and a later one fails', () => {
    const { rerender } = render(
      <AgentsPanel islands={[]} liveAgents={0} cloud={cloud({ status: 'stale' })} />,
    )
    rerender(
      <AgentsPanel
        islands={[]}
        liveAgents={0}
        cloud={cloud({ status: 'unavailable', reason: 'gh missing' })}
      />,
    )
    expect(tab('Cloud')).toBeChecked()
  })

  it('switches to Local only once, then stays wherever the user puts it', () => {
    const down = cloud({ status: 'unavailable', reason: 'no roster comment', islands: [] })
    const { rerender } = render(<AgentsPanel islands={[]} liveAgents={0} cloud={OFF} />)
    expect(tab('Cloud')).toBeChecked()
    rerender(<AgentsPanel islands={[]} liveAgents={0} cloud={down} />)
    expect(tab('Local')).toBeChecked()
    rerender(<AgentsPanel islands={[]} liveAgents={0} cloud={cloud()} />)
    expect(tab('Local')).toBeChecked()
    fireEvent.click(tab('Cloud'))
    rerender(<AgentsPanel islands={[]} liveAgents={0} cloud={{ ...down }} />)
    expect(tab('Cloud')).toBeChecked()
  })

  it("never overrides the user's own choice of Cloud", () => {
    const { rerender } = render(<AgentsPanel islands={[]} liveAgents={0} cloud={OFF} />)
    fireEvent.click(tab('Local'))
    fireEvent.click(tab('Cloud'))
    rerender(
      <AgentsPanel
        islands={[]}
        liveAgents={0}
        cloud={cloud({ status: 'unavailable', reason: 'gh missing' })}
      />,
    )
    expect(tab('Cloud')).toBeChecked()
  })

  it('keeps drawing the last good roster under the unavailable line', () => {
    const down = cloud({ status: 'unavailable', reason: 'gh missing' })
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={down} />)
    fireEvent.click(tab('Cloud'))
    expect(
      within(region()).getByText(
        line('Cloud roster unavailable: gh missing · roster from 1m 00s ago'),
      ),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: /^Director/ })).toBeVisible()
  })
})

describe('AgentsPanel local tab', () => {
  const local = () => fireEvent.click(tab('Local'))

  it('shows the empty state without islands', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={OFF} />)
    local()
    expect(within(region()).getByText('No agents running')).toBeVisible()
  })

  it('shows the empty state when every island is empty', () => {
    render(<AgentsPanel islands={[island('a', [])]} liveAgents={0} cloud={OFF} />)
    local()
    expect(within(region()).getByText('No agents running')).toBeVisible()
    expect(within(region()).queryAllByTestId('flow')).toHaveLength(0)
  })

  it('renders the web and the live count in the normal look', () => {
    render(<AgentsPanel islands={[island('a', ['working', 'done'])]} liveAgents={7} cloud={OFF} />)
    local()
    expect(within(region()).getByText('7')).toBeInTheDocument()
    expect(within(region()).getByRole('button', { name: /^role-a-1/ })).toBeVisible()
    expect(within(region()).queryByText('No agents running')).toBeNull()
    expect(within(region()).queryByText(/\btotal\b/)).toBeNull()
  })

  it('shows the total, working, finished and depth counts in the dense look', () => {
    const states: GraphAgent['state'][] = [
      'working',
      ...Array.from({ length: 3 }, () => 'working' as const),
      ...Array.from({ length: 2 }, () => 'done' as const),
      ...Array.from({ length: DENSE_NODE_COUNT - 5 }, () => 'idle' as const),
    ]
    const a = island('a', states, 4)
    const b = island('b', ['working', 'done'])
    const { total, working, finished, depth } = webCounts([a, b])
    expect(total).toBeGreaterThan(DENSE_NODE_COUNT)
    render(<AgentsPanel islands={[a, b]} liveAgents={3} cloud={OFF} />)
    local()
    const r = region()
    expect(within(r).getByText(new RegExp(`${total} total`))).toBeInTheDocument()
    expect(within(r).getByText(new RegExp(`${working} working`))).toBeInTheDocument()
    expect(within(r).getByText(new RegExp(`${finished} finished`))).toBeInTheDocument()
    expect(within(r).getByText(new RegExp(`${depth} deep`))).toBeInTheDocument()
  })
})

describe('AgentsPanel type', () => {
  it('sets the count in mono tabular figures, not uppercased, on both tabs', () => {
    render(<AgentsPanel islands={[]} liveAgents={7} cloud={cloud({ liveCloud: 3 })} />)
    expect(within(region()).getByText('3')).toHaveClass('font-mono', 'tabular-nums', 'normal-case')
    fireEvent.click(tab('Local'))
    expect(within(region()).getByText('7')).toHaveClass('font-mono', 'tabular-nums', 'normal-case')
  })

  it.each([
    ['stale', null, 'Roster from 1h 05m ago'],
    [
      'unavailable',
      'gh is signed out',
      'Cloud roster unavailable: gh is signed out · roster from 1h 05m ago',
    ],
  ] as const)(
    'sets only the age of a %s roster in mono, and keeps it from truncating',
    (status, reason, text) => {
      const roster = cloud({ status, reason, writtenAtMs: NOW - 65 * 60_000 })
      render(<AgentsPanel islands={[]} liveAgents={0} cloud={roster} />)
      fireEvent.click(tab('Cloud'))
      const age = within(region()).getByText('1h 05m')
      expect(age).toHaveClass('font-mono', 'tabular-nums')
      expect(age.parentElement).toHaveClass('shrink-0')
      expect(age.parentElement).not.toHaveClass('font-mono')
      const note = within(region()).getByText(line(text))
      expect(note).toContainElement(age)
      expect(note).not.toHaveClass('font-mono')
      expect(note).not.toHaveClass('truncate')
    },
  )

  it('leaves a note with no age in the body font, on either tab', () => {
    render(<AgentsPanel islands={[]} liveAgents={0} cloud={OFF} />)
    expect(within(region()).getByText('Reading the cloud roster…')).not.toHaveClass('font-mono')
    fireEvent.click(tab('Local'))
    expect(within(region()).getByText('No agents running')).not.toHaveClass('font-mono')
  })
})
