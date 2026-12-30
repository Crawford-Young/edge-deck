import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from './App'
import type { CodeSnapshot, ObsState } from './api'
import * as api from './api'

vi.mock('./api', () => ({
  obsState: vi.fn(),
  onObsState: vi.fn(),
  githubState: vi.fn(),
  onGithubState: vi.fn(),
  codeSnapshot: vi.fn(),
  onCodeChanged: vi.fn(),
  focusTerminal: vi.fn(),
  twitchState: vi.fn(),
  onTwitchState: vi.fn(),
}))

// Every obs-state subscriber, as the real event reaches each listener.
let obsListeners: ((s: ObsState) => void)[] = []
const cb = (s: ObsState) => obsListeners.forEach((fn) => fn(s))
let codeChanged: () => void

const live = (): CodeSnapshot => ({
  graphs: [],
  needsYou: [
    {
      label: 'Planner',
      waitingFor: 'approve the plan',
      sinceMs: Date.now() - 30_000,
      focus: { pid: 11, sessionId: 'sess-a', kind: 'interactive', title: 'demo' },
      source: 'local',
      url: null,
    },
  ],
  header: {
    startedAtMs: Date.now() - 60_000,
    sessionCostUsd: 2.5,
    todayUsd: 7,
    liveAgents: 4,
    needYou: 1,
  },
  cloud: { status: 'off', reason: null, writtenAtMs: null, liveCloud: 0, islands: [] },
})
const obsOff: ObsState = {
  connection: 'off',
  streaming: false,
  streamDropped: false,
  reconnecting: false,
  recording: false,
  streamPending: null,
  recordPending: null,
  refusal: null,
  scenes: [],
  programScene: null,
  mic: null,
  desktop: null,
  health: null,
}
const ev = (streaming: boolean): ObsState => ({ ...obsOff, connection: 'connected', streaming })

async function mount() {
  render(<App />)
  await act(async () => {})
}

beforeEach(() => {
  localStorage.clear()
  obsListeners = []
  vi.mocked(api.onObsState).mockImplementation((fn) => {
    obsListeners.push(fn)
    return Promise.resolve((() => {}) as never)
  })
  vi.mocked(api.obsState).mockResolvedValue(obsOff)
  vi.mocked(api.onGithubState).mockResolvedValue((() => {}) as never)
  vi.mocked(api.githubState).mockResolvedValue({
    status: 'loading',
    prs: [],
    issues: [],
    prTotal: 0,
    issueTotal: 0,
    partial: false,
  })
  vi.mocked(api.onCodeChanged).mockImplementation((fn) => {
    codeChanged = fn
    return Promise.resolve((() => {}) as never)
  })
  vi.mocked(api.codeSnapshot).mockReturnValue(new Promise(() => {}))
  vi.mocked(api.onTwitchState).mockResolvedValue((() => {}) as never)
  vi.mocked(api.twitchState).mockResolvedValue({
    auth: { status: 'not-configured' },
    chat: [],
    events: [],
    viewers: null,
    refused: [],
  })
  vi.mocked(api.focusTerminal).mockReset()
  vi.mocked(api.focusTerminal).mockResolvedValue(undefined)
})

describe('App', () => {
  it('shows the Code setup by default, beside the rail', async () => {
    await mount()
    expect(screen.getByRole('navigation', { name: 'Setups' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Needs you' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'edge-deck' })).toBeNull()
  })

  it('Code setup shows the three panels in order and an h1 named Code', async () => {
    await mount()
    const needs = screen.getByRole('region', { name: 'Needs you' })
    const agents = screen.getByRole('region', { name: 'Agents' })
    const github = screen.getByRole('region', { name: 'GitHub' })
    expect(needs.compareDocumentPosition(agents) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(agents.compareDocumentPosition(github) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1, name: 'Code' })).toBeInTheDocument()
    expect(screen.getByText('Loading agents…')).toBeInTheDocument()
    expect(within(needs).getByText('Loading…')).toBeInTheDocument()
    expect(within(agents).getByText('Reading the cloud roster…')).toBeInTheDocument()
    fireEvent.click(within(agents).getByRole('radio', { name: 'Local' }))
    expect(within(agents).getByText('Loading…')).toBeInTheDocument()
    expect(screen.getByText('Reading GitHub…')).toBeInTheDocument()
  })

  it('tapping Stream shows the Stream setup and its four panels', async () => {
    await mount()
    fireEvent.click(screen.getByRole('radio', { name: 'Stream' }))
    await act(async () => {})
    expect(screen.getByRole('heading', { level: 1, name: 'Stream' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Stream' })).toBeChecked()
    for (const name of ['OBS', 'Health', 'Chat', 'Events'])
      expect(screen.getByRole('region', { name })).toBeInTheDocument()
    expect(screen.getByText('No answer from OBS')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull()
  })

  it('re-tapping the selected setup keeps it selected', async () => {
    await mount()
    fireEvent.click(screen.getByRole('radio', { name: 'Code' }))
    expect(screen.getByRole('radio', { name: 'Code' })).toBeChecked()
    expect(screen.getByRole('region', { name: 'Agents' })).toBeInTheDocument()
  })

  const agentsTab = (name: 'Cloud' | 'Local') => screen.getByRole('radio', { name })
  const roster = (status: 'ok' | 'unavailable'): CodeSnapshot => ({
    ...live(),
    cloud: { status, reason: null, writtenAtMs: null, liveCloud: 0, islands: [] },
  })

  async function tapSetup(name: 'Stream' | 'Code') {
    fireEvent.click(screen.getByRole('radio', { name }))
    await act(async () => {})
  }

  it('keeps the chosen Agents tab across setup switches, tapped or at stream start', async () => {
    await mount()
    fireEvent.click(agentsTab('Local'))
    await tapSetup('Stream')
    await tapSetup('Code')
    expect(agentsTab('Local')).toBeChecked()
    act(() => cb(ev(true)))
    expect(screen.queryByRole('region', { name: 'Agents' })).toBeNull()
    act(() => cb(ev(false)))
    expect(agentsTab('Local')).toBeChecked()
  })

  it('keeps a tapped Cloud tab when the roster is unavailable on the way back', async () => {
    vi.mocked(api.codeSnapshot).mockResolvedValue(roster('unavailable'))
    await mount()
    expect(agentsTab('Local')).toBeChecked()
    fireEvent.click(agentsTab('Cloud'))
    await tapSetup('Stream')
    await tapSetup('Code')
    expect(agentsTab('Cloud')).toBeChecked()
  })

  it('does not let a roster that fails while away move the opening tab', async () => {
    vi.mocked(api.codeSnapshot).mockResolvedValue(roster('ok'))
    await mount()
    await tapSetup('Stream')
    vi.mocked(api.codeSnapshot).mockResolvedValue(roster('unavailable'))
    await act(async () => codeChanged())
    await tapSetup('Code')
    expect(agentsTab('Cloud')).toBeChecked()
  })

  it('switches to Stream while OBS streams and back when it stops', async () => {
    await mount()
    act(() => cb(ev(true)))
    expect(screen.getByRole('heading', { level: 1, name: 'Stream' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Stream' })).toBeChecked()
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull()
    act(() => cb(ev(false)))
    expect(screen.getByRole('region', { name: 'Needs you' })).toBeInTheDocument()
  })

  it('keeps Stream up and says OBS was live when the link drops mid-stream', async () => {
    await mount()
    act(() => cb(ev(true)))
    act(() => cb({ ...obsOff, streaming: true }))
    expect(screen.getByRole('radio', { name: 'Stream' })).toBeChecked()
    expect(screen.getByText('Lost OBS, was live')).toBeInTheDocument()
    expect(screen.queryByText('No answer from OBS')).toBeNull()
  })

  it('shows the stream status on the rail on every setup, and clears it when the stream ends', async () => {
    await mount()
    const status = screen.getByRole('status', { name: 'Stream status' })
    expect(status).toBeEmptyDOMElement()
    act(() => cb({ ...ev(true), mic: { name: 'Mic Placeholder', muted: true } }))
    for (const setup of ['Stream', 'Code']) {
      fireEvent.click(screen.getByRole('radio', { name: setup }))
      await act(async () => {})
      expect(screen.getByRole('heading', { level: 1, name: setup })).toBeInTheDocument()
      expect(within(status).getByText('Live')).toBeInTheDocument()
      expect(within(status).getByText('Mic muted')).toBeInTheDocument()
    }
    act(() => cb({ ...obsOff, streaming: true }))
    expect(status).toHaveTextContent(/^Lost OBS$/)
    act(() => cb(ev(false)))
    expect(status).toBeEmptyDOMElement()
  })

  it('fills the header, needs-you panel and agents count from the code snapshot', async () => {
    vi.mocked(api.codeSnapshot).mockResolvedValue(live())
    await mount()
    expect(screen.queryByText('Agents not read')).toBeNull()
    expect(screen.getByText('$2.50')).toBeInTheDocument()
    expect(screen.getByText('1 need you')).toBeInTheDocument()
    const needs = screen.getByRole('region', { name: 'Needs you' })
    expect(within(needs).getByText('approve the plan')).toBeInTheDocument()
    const agents = screen.getByRole('region', { name: 'Agents' })
    fireEvent.click(within(agents).getByRole('radio', { name: 'Local' }))
    expect(within(agents).getByText('4')).toBeInTheDocument()
  })

  it('tapping a needs-you row focuses that session', async () => {
    vi.mocked(api.codeSnapshot).mockResolvedValue(live())
    await mount()
    fireEvent.click(screen.getByRole('button', { name: /Planner/ }))
    expect(api.focusTerminal).toHaveBeenCalledWith({
      pid: 11,
      sessionId: 'sess-a',
      kind: 'interactive',
      title: 'demo',
    })
  })

  it('refetches on code-changed', async () => {
    vi.mocked(api.codeSnapshot).mockResolvedValue(live())
    await mount()
    vi.mocked(api.codeSnapshot).mockResolvedValue({
      graphs: [],
      needsYou: [],
      header: { startedAtMs: null, sessionCostUsd: null, todayUsd: 0, liveAgents: 0, needYou: 0 },
      cloud: { status: 'off', reason: null, writtenAtMs: null, liveCloud: 0, islands: [] },
    })
    await act(async () => codeChanged())
    expect(screen.getByText('No local waits · cloud not read')).toBeInTheDocument()
    expect(screen.queryByText('1 need you')).toBeNull()
  })

  it('loads while the engine starts, then shows its snapshot on code-changed', async () => {
    // null: the backend's engine is still opening its store.
    vi.mocked(api.codeSnapshot).mockResolvedValue(null)
    await mount()
    expect(api.codeSnapshot).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Loading agents…')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    vi.mocked(api.codeSnapshot).mockResolvedValue(live())
    await act(async () => codeChanged())
    expect(screen.queryByText('Loading agents…')).toBeNull()
    expect(screen.getByText('1 need you')).toBeInTheDocument()
  })

  it('stops loading and says nothing was read when the engine fails to start', async () => {
    vi.mocked(api.codeSnapshot).mockResolvedValue(null)
    await mount()
    vi.mocked(api.codeSnapshot).mockRejectedValue('the Code engine did not start: no store')
    await act(async () => codeChanged())
    expect(screen.getByRole('alert')).toHaveTextContent('the Code engine did not start: no store')
    expect(screen.queryByText('Loading agents…')).toBeNull()
    expect(screen.getByText('Waits not read')).toBeInTheDocument()
    expect(screen.queryByText('Nothing needs you')).toBeNull()
  })

  it('shows a failed code read as an alert', async () => {
    vi.mocked(api.codeSnapshot).mockRejectedValue('the Code store did not open')
    await mount()
    expect(screen.getByRole('alert')).toHaveTextContent('the Code store did not open')
  })
})
