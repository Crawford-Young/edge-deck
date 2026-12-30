import { act, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ObsState, TwitchState } from '../api'
import * as api from '../api'
import { StreamSetup } from './StreamSetup'

vi.mock('../api', () => ({
  obsState: vi.fn(),
  onObsState: vi.fn(),
  twitchState: vi.fn(),
  onTwitchState: vi.fn(),
  obsSetScene: vi.fn(),
  obsSetMute: vi.fn(),
  obsStream: vi.fn(),
  obsRecord: vi.fn(),
  twitchSignIn: vi.fn(),
  twitchSignOut: vi.fn(),
}))

const obs: ObsState = {
  connection: 'connected',
  streaming: true,
  streamDropped: false,
  reconnecting: false,
  recording: false,
  streamPending: null,
  recordPending: null,
  refusal: null,
  scenes: ['Scene Alpha', 'Scene Beta'],
  programScene: 'Scene Alpha',
  mic: { name: 'Mic Placeholder', muted: false },
  desktop: { name: 'Desktop Placeholder', muted: false },
  health: {
    cpuPct: 3,
    renderMs: 1,
    renderSkippedPct: 0,
    droppedPct: 0,
    droppedWarnPct: 1,
    bitrateKbps: 6000,
    stalled: false,
    uptimeMs: 60_000,
  },
}

const twitch: TwitchState = {
  auth: { status: 'signed-in', login: 'synthetic_streamer' },
  chat: [],
  events: [],
  viewers: 42,
  refused: [],
}

let obsEvent: (s: ObsState) => void
let twitchEvent: (s: TwitchState) => void

async function mount() {
  render(<StreamSetup />)
  await act(async () => {})
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(api.onObsState).mockImplementation((fn) => {
    obsEvent = fn
    return Promise.resolve((() => {}) as never)
  })
  vi.mocked(api.onTwitchState).mockImplementation((fn) => {
    twitchEvent = fn
    return Promise.resolve((() => {}) as never)
  })
  vi.mocked(api.obsState).mockResolvedValue(obs)
  vi.mocked(api.twitchState).mockResolvedValue(twitch)
})

describe('StreamSetup', () => {
  it('lays out OBS, Health, Chat and Events left to right under an h1 named Stream', async () => {
    await mount()
    expect(screen.getByRole('heading', { level: 1, name: 'Stream' })).toBeInTheDocument()
    const regions = ['OBS', 'Health', 'Chat', 'Events'].map((name) =>
      screen.getByRole('region', { name }),
    )
    regions.slice(1).forEach((next, i) => {
      const before = regions[i] as HTMLElement
      expect(before.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })
  })

  it('groups OBS and Health as stream controls, apart from Chat and Events as live feeds', async () => {
    await mount()
    const controls = screen.getByRole('group', { name: 'Stream controls' })
    const feeds = screen.getByRole('group', { name: 'Live feeds' })
    const named = (group: HTMLElement) =>
      within(group)
        .getAllByRole('region')
        .map((r) => within(r).getByRole('heading', { level: 2 }).textContent)
    expect(named(controls)).toEqual(['OBS', 'Health'])
    expect(named(feeds)).toEqual(['Chat', 'Events'])
    // The rule between the groups; its look is checked in a browser, not here.
    expect(feeds).toHaveClass('border-l')
  })

  it('shows the checking and connecting states before the backend answers', () => {
    vi.mocked(api.obsState).mockReturnValue(new Promise(() => {}))
    vi.mocked(api.twitchState).mockReturnValue(new Promise(() => {}))
    render(<StreamSetup />)
    expect(screen.getByText('Connecting to OBS…')).toBeInTheDocument()
    expect(screen.getAllByText('Checking Twitch sign-in…')).toHaveLength(2)
  })

  it('feeds the panels from the OBS and Twitch states, viewers included', async () => {
    await mount()
    const obsRegion = screen.getByRole('region', { name: 'OBS' })
    expect(within(obsRegion).getByRole('button', { name: 'Scene Alpha' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    const health = screen.getByRole('region', { name: 'Health' })
    expect(within(health).getByText('Viewers', { selector: 'dt' }).closest('dl')).toHaveTextContent(
      '42',
    )
    expect(
      within(screen.getByRole('region', { name: 'Events' })).getByText('synthetic_streamer'),
    ).toBeInTheDocument()
  })

  it.each<TwitchState['auth']>([
    { status: 'not-configured' },
    { status: 'checking' },
    { status: 'signed-out' },
    { status: 'pending', userCode: 'ABCDEFGH', verificationUri: 'u', expiresAtMs: 0 },
    { status: 'error', message: 'synthetic' },
    { status: 'unavailable', message: 'synthetic' },
    { status: 'sign-out-failed', message: 'synthetic' },
  ])('shows no viewer count while Twitch auth is $status', async (auth) => {
    await mount()
    act(() => twitchEvent({ ...twitch, auth }))
    const health = screen.getByRole('region', { name: 'Health' })
    const tile = within(health).getByText('Viewers', { selector: 'dt' }).closest('dl')
    expect(tile).toHaveTextContent('—')
    expect(tile).not.toHaveTextContent('42')
  })

  it('follows OBS and Twitch events without a restart', async () => {
    await mount()
    act(() =>
      obsEvent({
        ...obs,
        connection: 'off',
        streaming: false,
        health: null,
        scenes: [],
        programScene: null,
      }),
    )
    expect(screen.getByText('No answer from OBS')).toBeInTheDocument()
    act(() => twitchEvent({ ...twitch, auth: { status: 'signed-out' } }))
    expect(screen.getAllByRole('button', { name: 'Sign in to Twitch' })).toHaveLength(2)
    act(() => obsEvent(obs))
    expect(screen.getByRole('button', { name: 'Scene Beta' })).toBeInTheDocument()
  })
})
