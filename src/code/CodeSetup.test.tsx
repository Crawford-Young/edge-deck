import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { focusTerminal, openUrl, type CodeSnapshot, type GithubState } from '../api'
import { CodeSetup } from './CodeSetup'
import { useGithub } from './useGithub'

vi.mock('./useGithub', () => ({ useGithub: vi.fn() }))
vi.mock('../api', () => ({ focusTerminal: vi.fn(), openUrl: vi.fn() }))
vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  ...(await import('../../tests/xyflow-mock')),
}))

const NOW = new Date(2030, 0, 15, 12, 0, 0).getTime()

const snapshot = (over: Partial<CodeSnapshot> = {}): CodeSnapshot => ({
  graphs: [],
  needsYou: [],
  header: { startedAtMs: NOW - 5_000, sessionCostUsd: 1.2, todayUsd: 3, liveAgents: 2, needYou: 1 },
  cloud: { status: 'off', reason: null, writtenAtMs: null, liveCloud: 0, islands: [] },
  ...over,
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  vi.mocked(useGithub).mockReturnValue({
    status: 'loading',
    prs: [],
    issues: [],
    prTotal: 0,
    issueTotal: 0,
    partial: false,
  })
  vi.mocked(focusTerminal).mockReset()
  vi.mocked(focusTerminal).mockResolvedValue(undefined)
  vi.mocked(openUrl).mockReset()
  vi.mocked(openUrl).mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('CodeSetup', () => {
  it('renders header and the three panels in order, loading, before a snapshot', () => {
    render(<CodeSetup snapshot={null} />)
    expect(screen.getByText('Loading agents…')).toBeInTheDocument()
    expect(screen.queryByText('Agents not read')).toBeNull()
    const needs = screen.getByRole('region', { name: 'Needs you' })
    const agents = screen.getByRole('region', { name: 'Agents' })
    const github = screen.getByRole('region', { name: 'GitHub' })
    expect(within(needs).queryByText('0')).toBeNull()
    expect(within(agents).queryByText('0')).toBeNull()
    expect(needs.compareDocumentPosition(agents) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(agents.compareDocumentPosition(github) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(needs).getByText('Loading…')).toBeInTheDocument()
    expect(within(needs).queryByText('Nothing needs you')).toBeNull()
    fireEvent.click(within(agents).getByRole('radio', { name: 'Local' }))
    expect(within(agents).getByText('Loading…')).toBeInTheDocument()
    expect(within(agents).queryByText('No agents running')).toBeNull()
    expect(within(github).getByText('Reading GitHub…')).toBeInTheDocument()
  })

  it('is not loading once a read failed with no snapshot: it says nothing was read', () => {
    render(<CodeSetup snapshot={null} error="the Code engine did not start: no store" />)
    expect(screen.getByRole('alert')).toHaveTextContent('the Code engine did not start: no store')
    expect(screen.queryByText('Loading agents…')).toBeNull()
    expect(screen.getByText('Agents not read')).toBeInTheDocument()
    expect(screen.queryByText('No live session')).toBeNull()
    const needs = screen.getByRole('region', { name: 'Needs you' })
    expect(within(needs).getByText('Waits not read')).toBeInTheDocument()
    expect(within(needs).queryByText('Nothing needs you')).toBeNull()
    expect(within(needs).queryByText('0')).toBeNull()
    const agents = screen.getByRole('region', { name: 'Agents' })
    expect(within(agents).getByText('Cloud roster not read')).toBeInTheDocument()
    expect(within(agents).queryByText('Reading the cloud roster…')).toBeNull()
    expect(within(agents).queryByText('0')).toBeNull()
    fireEvent.click(within(agents).getByRole('radio', { name: 'Local' }))
    expect(within(agents).getByText('Local agents not read')).toBeInTheDocument()
    expect(within(agents).queryByText('No agents running')).toBeNull()
    expect(within(agents).queryByText('Loading…')).toBeNull()
    expect(within(agents).queryByText('0')).toBeNull()
  })

  it('keeps the last snapshot, with the alert above it, when a later read fails', () => {
    const roster = { ...snapshot().cloud, status: 'ok' as const, writtenAtMs: NOW }
    render(<CodeSetup snapshot={snapshot({ cloud: roster })} error="the Code store did not open" />)
    expect(screen.getByRole('alert')).toHaveTextContent('the Code store did not open')
    expect(screen.getByText('$1.20')).toBeInTheDocument()
    const needs = screen.getByRole('region', { name: 'Needs you' })
    expect(within(needs).getByText('Nothing needs you')).toBeInTheDocument()
    expect(within(needs).getByText('0')).toBeInTheDocument()
    expect(screen.queryByText(/not read/)).toBeNull()
  })

  it('says how old the data is after a later read fails, until a good read', () => {
    const aged = (_: string, el: Element | null) =>
      el?.tagName === 'P' && el.textContent === 'Showing data read 2m 05s ago'
    const view = render(<CodeSetup snapshot={snapshot()} readAtMs={NOW} />)
    expect(screen.queryByText(/Showing data/)).toBeNull()

    act(() => vi.advanceTimersByTime(125_000))
    view.rerender(<CodeSetup snapshot={snapshot()} readAtMs={NOW} error="store locked" />)
    expect(screen.getByText(aged)).toBeInTheDocument()
    // Outside the alert, or a screen reader would repeat it every second.
    expect(screen.getByRole('alert')).toHaveTextContent(/^store locked$/)
    act(() => vi.advanceTimersByTime(1_000))
    expect(screen.getByText('2m 06s')).toHaveClass('font-mono', 'tabular-nums')

    view.rerender(<CodeSetup snapshot={snapshot()} readAtMs={Date.now()} />)
    expect(screen.queryByText(/Showing data/)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('gives no data age when there is no data to age', () => {
    render(<CodeSetup snapshot={null} readAtMs={NOW} error="store locked" />)
    expect(screen.queryByText(/Showing data/)).toBeNull()
  })

  it('recovers the counts when a good read follows a roster that was never read', () => {
    const unread = { ...snapshot().cloud, status: 'unavailable' as const, reason: 'no gh' }
    const view = render(<CodeSetup snapshot={snapshot({ cloud: unread })} />)
    const needs = screen.getByRole('region', { name: 'Needs you' })
    const agents = screen.getByRole('region', { name: 'Agents' })
    fireEvent.click(within(agents).getByRole('radio', { name: 'Cloud' }))
    expect(within(needs).getByText('No local waits · cloud not read')).toBeInTheDocument()
    expect(within(needs).queryByText('0')).toBeNull()
    expect(within(agents).queryByText('0')).toBeNull()

    const read = { ...snapshot().cloud, status: 'ok' as const, writtenAtMs: NOW }
    view.rerender(<CodeSetup snapshot={snapshot({ cloud: read })} />)
    expect(within(needs).getByText('Nothing needs you')).toBeInTheDocument()
    expect(within(needs).getByText('0')).toBeInTheDocument()
    expect(within(agents).getByText('0')).toBeInTheDocument()
    expect(screen.queryByText(/not read/)).toBeNull()
  })

  it('is not loading with a snapshot', () => {
    render(<CodeSetup snapshot={snapshot({ header: { ...snapshot().header, liveAgents: 0 } })} />)
    expect(screen.queryByText('Loading agents…')).toBeNull()
    expect(screen.queryByText('Loading…')).toBeNull()
    expect(screen.getByText('No local waits · cloud not read')).toBeInTheDocument()
  })

  it('has a level-1 heading named Code', () => {
    render(<CodeSetup snapshot={null} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Code' })).toBeInTheDocument()
  })

  it('renders the GitHub panel from the GitHub state', () => {
    const state: GithubState = {
      status: 'ok',
      prs: [
        {
          repo: 'octo/widgets',
          number: 7,
          title: 'Add a gizmo',
          url: 'https://example.test/octo/widgets/pull/7',
          draft: false,
          checks: 'failing',
        },
      ],
      issues: [
        {
          repo: 'octo/gadgets',
          number: 9,
          title: 'Gizmo is slow',
          url: 'https://example.test/octo/gadgets/issues/9',
        },
      ],
      prTotal: 1,
      issueTotal: 1,
      partial: false,
    }
    vi.mocked(useGithub).mockReturnValue(state)
    render(<CodeSetup snapshot={null} />)
    const github = screen.getByRole('region', { name: 'GitHub' })
    expect(within(github).getByText('Add a gizmo')).toBeInTheDocument()
    expect(within(github).getByText('Gizmo is slow')).toBeInTheDocument()
    expect(within(github).getByText('1 PR · 1 issue')).toBeInTheDocument()
    expect(screen.queryByText('GitHub panel coming soon')).toBeNull()
  })

  it('passes the snapshot to the header and needs-you panel, and its graphs and live count to the agents panel', () => {
    render(
      <CodeSetup
        snapshot={snapshot({
          needsYou: [
            {
              label: 'Planner',
              waitingFor: 'approve the plan',
              sinceMs: NOW - 45_000,
              focus: null,
              source: 'local',
              url: null,
            },
          ],
          graphs: [
            {
              sessionId: 'sess-g',
              startedAtMs: null,
              sessionCostUsd: null,
              agents: [
                {
                  id: 1,
                  parent: null,
                  kind: 'orchestrator',
                  role: 'conductor',
                  chargeKey: null,
                  name: null,
                  state: 'working',
                  costUsd: null,
                  contextPct: null,
                  depth: 0,
                  focus: { pid: 1, sessionId: 'uuid-1', title: 't1', kind: 'interactive' },
                },
              ],
              edges: [],
            },
          ],
        })}
      />,
    )
    expect(screen.getByText('$1.20')).toBeInTheDocument()
    expect(screen.getByText('1 need you')).toBeInTheDocument()
    const needs = screen.getByRole('region', { name: 'Needs you' })
    expect(within(needs).getByText('Planner')).toBeInTheDocument()
    expect(within(needs).getByText('approve the plan')).toBeInTheDocument()
    const agents = screen.getByRole('region', { name: 'Agents' })
    fireEvent.click(within(agents).getByRole('radio', { name: 'Local' }))
    expect(within(agents).getByText('2')).toBeInTheDocument()
    expect(within(agents).getByRole('button', { name: /^conductor/ })).toBeInTheDocument()
    expect(within(agents).queryByText('No agents running')).toBeNull()
  })

  it('opens the Agents panel on Cloud with the roster, counting live cloud sessions', () => {
    render(
      <CodeSetup
        snapshot={snapshot({
          cloud: {
            status: 'ok',
            reason: null,
            writtenAtMs: NOW - 60_000,
            liveCloud: 5,
            islands: [
              {
                sessionId: 'cloud-s',
                nodes: [
                  {
                    id: 1,
                    title: 'Placeholder director',
                    status: 'working',
                    model: null,
                    url: 'https://claude.ai/code/session_placeholder',
                    depth: 0,
                  },
                ],
                edges: [],
              },
            ],
          },
        })}
      />,
    )
    const agents = screen.getByRole('region', { name: 'Agents' })
    expect(within(agents).getByRole('radio', { name: 'Cloud' })).toBeChecked()
    expect(within(agents).getByText('5')).toBeInTheDocument()
    expect(
      within(agents).getByRole('button', { name: /^Placeholder director/ }),
    ).toBeInTheDocument()
  })

  it('opens on Local when the roster is unavailable, saying why on the Cloud tab', () => {
    render(
      <CodeSetup
        snapshot={snapshot({
          cloud: {
            status: 'unavailable',
            reason: 'gh is not installed',
            writtenAtMs: null,
            liveCloud: 0,
            islands: [],
          },
        })}
      />,
    )
    const agents = screen.getByRole('region', { name: 'Agents' })
    expect(within(agents).getByRole('radio', { name: 'Local' })).toBeChecked()
    fireEvent.click(within(agents).getByRole('radio', { name: 'Cloud' }))
    expect(within(agents).getByText('gh is not installed').parentElement).toHaveTextContent(
      'Cloud roster unavailable: gh is not installed',
    )
  })

  it('lists a cloud wait in Needs you on either tab, badged and opening its page', () => {
    const page = 'https://claude.ai/code/session_placeholder'
    render(
      <CodeSetup
        snapshot={snapshot({
          needsYou: [
            {
              label: 'Worker',
              waitingFor: 'review the PR',
              sinceMs: NOW - 9_000,
              focus: null,
              source: 'cloud',
              url: page,
            },
          ],
        })}
      />,
    )
    const needs = screen.getByRole('region', { name: 'Needs you' })
    const row = within(needs).getByRole('button', { name: /Worker/ })
    expect(row).toHaveAccessibleName(/\bcloud\b/)
    fireEvent.click(screen.getByRole('radio', { name: 'Local' }))
    fireEvent.click(within(needs).getByRole('button', { name: /Worker/ }))
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(page)
    expect(focusTerminal).not.toHaveBeenCalled()
  })

  it('a needs-you row with focus taps through to focusTerminal', () => {
    const f = { pid: 77, sessionId: 'sess-x', kind: 'interactive' as const, title: 'demo' }
    render(
      <CodeSetup
        snapshot={snapshot({
          needsYou: [
            {
              label: 'Builder',
              waitingFor: 'pick one',
              sinceMs: NOW - 9_000,
              focus: f,
              source: 'local',
              url: null,
            },
          ],
        })}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Builder/ }))
    expect(focusTerminal).toHaveBeenCalledWith(f)
  })

  it('shows a failed snapshot read as an alert, with the message', () => {
    render(<CodeSetup snapshot={null} error="the Code store did not open" />)
    expect(screen.getByRole('alert')).toHaveTextContent('the Code store did not open')
    expect(screen.getByRole('alert')).toHaveClass('text-destructive-text')
  })

  it('shows no alert without an error', () => {
    render(<CodeSetup snapshot={snapshot()} error={null} />)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
