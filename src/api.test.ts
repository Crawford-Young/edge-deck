import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  codeSnapshot,
  onCodeChanged,
  type CodeSnapshot,
  focusTerminal,
  githubState,
  obsDismissDrop,
  obsRecord,
  obsSetMute,
  obsSetScene,
  obsState,
  obsStream,
  onGithubState,
  onObsState,
  onTwitchState,
  openUrl,
  twitchSignIn,
  twitchSignOut,
  twitchState,
  type GithubState,
  type ObsState,
  type SessionKind,
  type TwitchState,
} from './api'

const { invoke, listen } = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen }))

beforeEach(() => {
  invoke.mockReset()
  listen.mockReset()
})

const obsIdle = (connection: ObsState['connection']): ObsState => ({
  connection,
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
})

const obsLive: ObsState = {
  connection: 'connected',
  streaming: true,
  streamDropped: false,
  reconnecting: false,
  recording: false,
  streamPending: null,
  recordPending: null,
  refusal: null,
  scenes: ['Scene One', 'Scene Two'],
  programScene: 'Scene Two',
  mic: { name: 'Mic Placeholder', muted: true },
  desktop: { name: 'Desktop Placeholder', muted: false },
  health: {
    cpuPct: 4.5,
    renderMs: 1.25,
    renderSkippedPct: 0,
    droppedPct: 0.2,
    droppedWarnPct: 1,
    bitrateKbps: 6000,
    stalled: false,
    uptimeMs: 90_000,
  },
}

describe('obsState', () => {
  it('asks the backend for the current OBS state', async () => {
    const state = obsLive
    invoke.mockResolvedValueOnce(state)
    await expect(obsState()).resolves.toEqual(state)
    expect(invoke).toHaveBeenCalledWith('obs_state')
  })
})

describe('OBS commands', () => {
  it('switches the program scene by name', async () => {
    invoke.mockResolvedValueOnce(undefined)
    await expect(obsSetScene('Scene Two')).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledWith('obs_set_scene', { scene: 'Scene Two' })
  })

  it('mutes or unmutes an input by its OBS name', async () => {
    invoke.mockResolvedValue(undefined)
    await obsSetMute('Mic Placeholder', true)
    await obsSetMute('Desktop Placeholder', false)
    expect(invoke.mock.calls).toEqual([
      ['obs_set_mute', { input: 'Mic Placeholder', muted: true }],
      ['obs_set_mute', { input: 'Desktop Placeholder', muted: false }],
    ])
  })

  it('starts and stops the stream and the recording', async () => {
    invoke.mockResolvedValue(undefined)
    await obsStream(true)
    await obsStream(false)
    await obsRecord(true)
    await obsRecord(false)
    await obsDismissDrop()
    expect(invoke.mock.calls).toEqual([
      ['obs_stream', { active: true }],
      ['obs_stream', { active: false }],
      ['obs_record', { active: true }],
      ['obs_record', { active: false }],
      ['obs_dismiss_drop'],
    ])
  })

  it("rejects with the backend's message when OBS is not connected", async () => {
    invoke.mockRejectedValueOnce('OBS is not connected')
    await expect(obsSetScene('Scene One')).rejects.toBe('OBS is not connected')
  })
})

describe('focusTerminal', () => {
  it('invokes focus_terminal with the session fields as camelCase args', async () => {
    invoke.mockResolvedValueOnce(undefined)
    await expect(
      focusTerminal({
        pid: 4242,
        sessionId: 'sess-abc_1',
        title: 'fix the parser',
        kind: 'background',
      }),
    ).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledWith('focus_terminal', {
      pid: 4242,
      sessionId: 'sess-abc_1',
      title: 'fix the parser',
      kind: 'background',
    })
  })

  it('passes interactive sessions through unchanged', async () => {
    invoke.mockResolvedValueOnce(undefined)
    const kind: SessionKind = 'interactive'
    await focusTerminal({ pid: 7, sessionId: 's', title: '', kind })
    expect(invoke).toHaveBeenCalledWith('focus_terminal', {
      pid: 7,
      sessionId: 's',
      title: '',
      kind: 'interactive',
    })
  })

  it('rejects with the backend error message', async () => {
    invoke.mockRejectedValueOnce('terminal not found')
    await expect(
      focusTerminal({ pid: 1, sessionId: 's', title: 't', kind: 'interactive' }),
    ).rejects.toBe('terminal not found')
  })
})

describe('onObsState', () => {
  it('subscribes to obs-state and hands each payload to the callback', async () => {
    const unlisten = vi.fn()
    listen.mockResolvedValueOnce(unlisten)
    const seen: ObsState[] = []

    const stop = await onObsState((state) => seen.push(state))

    expect(listen).toHaveBeenCalledWith('obs-state', expect.any(Function))
    const [, handler] = listen.mock.lastCall as [string, (event: { payload: ObsState }) => void]
    handler({ payload: obsLive })
    handler({ payload: obsIdle('auth-failed') })
    expect(seen).toEqual([obsLive, obsIdle('auth-failed')])
    expect(stop).toBe(unlisten)
  })
})

const sample: GithubState = {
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
      repo: 'octo/widgets',
      number: 9,
      title: 'Gizmo is slow',
      url: 'https://example.test/octo/widgets/issues/9',
    },
  ],
  prTotal: 120,
  issueTotal: 51,
  partial: false,
}

describe('githubState', () => {
  it('asks the backend for the current GitHub state', async () => {
    invoke.mockResolvedValueOnce(sample)
    await expect(githubState()).resolves.toEqual(sample)
    expect(invoke).toHaveBeenCalledWith('github_state')
  })
})

describe('onGithubState', () => {
  it('subscribes to github-state and hands each payload to the callback', async () => {
    const unlisten = vi.fn()
    listen.mockResolvedValueOnce(unlisten)
    const seen: GithubState[] = []

    const stop = await onGithubState((state) => seen.push(state))

    expect(listen).toHaveBeenCalledWith('github-state', expect.any(Function))
    const [, handler] = listen.mock.lastCall as [string, (event: { payload: GithubState }) => void]
    handler({ payload: sample })
    handler({
      payload: {
        status: 'signed-out',
        prs: [],
        issues: [],
        prTotal: 0,
        issueTotal: 0,
        partial: false,
      },
    })
    expect(seen).toEqual([
      sample,
      { status: 'signed-out', prs: [], issues: [], prTotal: 0, issueTotal: 0, partial: false },
    ])
    expect(stop).toBe(unlisten)
  })
})

const codeSample: CodeSnapshot = {
  graphs: [],
  needsYou: [
    {
      label: 'planner',
      waitingFor: 'approve the plan',
      sinceMs: 1000,
      focus: { pid: 0, sessionId: 's-1', kind: 'background', title: 'demo' },
      source: 'local',
      url: null,
    },
    {
      label: 'repo-director_demo',
      waitingFor: 'blocked in the cloud',
      sinceMs: 2000,
      focus: null,
      source: 'cloud',
      url: 'https://claude.ai/code/session_demo',
    },
  ],
  header: { startedAtMs: null, sessionCostUsd: null, todayUsd: 0, liveAgents: 0, needYou: 2 },
  cloud: {
    status: 'stale',
    reason: null,
    writtenAtMs: 900,
    liveCloud: 1,
    islands: [
      {
        sessionId: 'c-root',
        nodes: [
          {
            id: -1,
            title: 'director_demo',
            status: 'review-ready',
            model: null,
            url: 'https://claude.ai/code/session_root',
            depth: 0,
          },
          {
            id: -2,
            title: 'repo-director_demo',
            status: 'blocked',
            model: 'model-a',
            url: 'https://claude.ai/code/session_demo',
            depth: 1,
          },
        ],
        edges: [{ parent: -1, child: -2 }],
      },
    ],
  },
}

describe('codeSnapshot', () => {
  it('asks the backend for the current Code snapshot', async () => {
    invoke.mockResolvedValueOnce(codeSample)
    await expect(codeSnapshot()).resolves.toEqual(codeSample)
    expect(invoke).toHaveBeenCalledWith('code_snapshot')
  })

  it('resolves null while the Code engine is still starting', async () => {
    invoke.mockResolvedValueOnce(null)
    await expect(codeSnapshot()).resolves.toBeNull()
  })

  it('rejects with the backend error message', async () => {
    invoke.mockRejectedValueOnce('the Code store did not open')
    await expect(codeSnapshot()).rejects.toBe('the Code store did not open')
  })
})

describe('openUrl', () => {
  it('asks the backend to open the page in the default browser', async () => {
    invoke.mockResolvedValueOnce(undefined)
    await expect(openUrl('https://claude.ai/code/session_demo')).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledWith('open_url', { url: 'https://claude.ai/code/session_demo' })
  })

  it('rejects with the backend error message', async () => {
    invoke.mockRejectedValueOnce('only a https://claude.ai/ page opens')
    await expect(openUrl('https://example.com/')).rejects.toBe(
      'only a https://claude.ai/ page opens',
    )
  })
})

const twitchSample: TwitchState = {
  auth: { status: 'signed-in', login: 'synthetic_streamer' },
  chat: [{ id: 'c1', user: 'Viewer_One', color: null, text: 'hello', mention: false, atMs: 5 }],
  events: [{ id: 'e1', kind: 'raid', user: 'Other_Channel', detail: '12 viewers', atMs: 6 }],
  viewers: 37,
  refused: [],
}

describe('twitchState', () => {
  it('asks the backend for the current Twitch state', async () => {
    invoke.mockResolvedValueOnce(twitchSample)
    await expect(twitchState()).resolves.toEqual(twitchSample)
    expect(invoke).toHaveBeenCalledWith('twitch_state')
  })
})

describe('twitchSignIn', () => {
  it('asks the backend to start the device code sign-in', async () => {
    invoke.mockResolvedValueOnce(undefined)
    await expect(twitchSignIn()).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledWith('twitch_sign_in')
  })
})

describe('twitchSignOut', () => {
  it('asks the backend to forget the Twitch tokens', async () => {
    invoke.mockResolvedValueOnce(undefined)
    await expect(twitchSignOut()).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledWith('twitch_sign_out')
  })
})

describe('onTwitchState', () => {
  it('subscribes to twitch-state and hands each payload to the callback', async () => {
    const unlisten = vi.fn()
    listen.mockResolvedValueOnce(unlisten)
    const seen: TwitchState[] = []

    const stop = await onTwitchState((state) => seen.push(state))

    expect(listen).toHaveBeenCalledWith('twitch-state', expect.any(Function))
    const [, handler] = listen.mock.lastCall as [string, (event: { payload: TwitchState }) => void]
    const pending: TwitchState = {
      auth: {
        status: 'pending',
        userCode: 'ABCDEFGH',
        verificationUri: 'https://example.test/activate',
        expiresAtMs: 1_800_000,
      },
      chat: [],
      events: [],
      viewers: null,
      refused: [],
    }
    handler({ payload: pending })
    handler({ payload: twitchSample })
    expect(seen).toEqual([pending, twitchSample])
    expect(stop).toBe(unlisten)
  })
})

describe('onCodeChanged', () => {
  it('subscribes to code-changed and calls back once per event, without a payload', async () => {
    const unlisten = vi.fn()
    listen.mockResolvedValueOnce(unlisten)
    const cb = vi.fn()

    const stop = await onCodeChanged(cb)

    expect(listen).toHaveBeenCalledWith('code-changed', expect.any(Function))
    const [, handler] = listen.mock.lastCall as [string, (event: { payload: null }) => void]
    handler({ payload: null })
    handler({ payload: null })
    expect(cb).toHaveBeenCalledTimes(2)
    expect(cb).toHaveBeenCalledWith()
    expect(stop).toBe(unlisten)
  })
})
