import { describe, expect, it } from 'vitest'
import type { ObsConnection, ObsHealth, ObsState } from '../api'
import { streamFlags } from './streamFlags'

const health = (extra: Partial<ObsHealth> = {}): ObsHealth => ({
  cpuPct: 3,
  renderMs: 1,
  renderSkippedPct: 0,
  droppedPct: 0,
  droppedWarnPct: 1,
  bitrateKbps: 6000,
  stalled: false,
  uptimeMs: 60_000,
  ...extra,
})

const obs = (extra: Partial<ObsState> = {}): ObsState => ({
  connection: 'connected',
  streaming: true,
  streamDropped: false,
  reconnecting: false,
  recording: false,
  streamPending: null,
  recordPending: null,
  refusal: null,
  scenes: [],
  programScene: null,
  mic: { name: 'Mic Placeholder', muted: false },
  desktop: { name: 'Desktop Placeholder', muted: false },
  health: health(),
  ...extra,
})

/** The names of the flags that are set. */
const set = (state: ObsState) =>
  Object.entries(streamFlags(state))
    .filter(([, on]) => on)
    .map(([name]) => name)
    .sort()

const muted = { name: 'Mic Placeholder', muted: true }

describe('streamFlags', () => {
  it('is only live for a healthy stream', () => {
    expect(set(obs())).toEqual(['live'])
  })

  it('is live before the first sample, and without a mic', () => {
    expect(set(obs({ health: null, mic: null }))).toEqual(['live'])
  })

  it.each<ObsConnection>(['off', 'connecting', 'auth-failed'])(
    'is only lost when the link to a live OBS is %s',
    (connection) => {
      expect(set(obs({ connection, mic: null, desktop: null, health: null }))).toEqual(['lost'])
    },
  )

  it('is not live while OBS reconnects or sends nothing', () => {
    expect(set(obs({ reconnecting: true }))).toEqual(['reconnecting'])
    expect(set(obs({ health: health({ stalled: true }) }))).toEqual(['stalled'])
    expect(set(obs({ reconnecting: true, health: health({ stalled: true }) }))).toEqual([
      'reconnecting',
      'stalled',
    ])
  })

  it('is dropped, and nothing else, once the stream ended unasked, OBS there or not', () => {
    for (const connection of ['connected', 'off', 'connecting', 'auth-failed'] as const) {
      expect(set(obs({ connection, streaming: false, streamDropped: true }))).toEqual(['dropped'])
    }
  })

  it('stays live with the mic muted or frames dropping', () => {
    expect(set(obs({ mic: muted }))).toEqual(['live', 'micMuted'])
    expect(set(obs({ health: health({ droppedPct: 2.5 }) }))).toEqual(['dropping', 'live'])
  })

  it('leaves desktop audio out of the mic flag', () => {
    expect(set(obs({ desktop: { name: 'Desktop Placeholder', muted: true } }))).toEqual(['live'])
  })

  it("counts frames as dropping only above the backend's threshold", () => {
    expect(set(obs({ health: health({ droppedPct: 2, droppedWarnPct: 2 }) }))).toEqual(['live'])
    expect(set(obs({ health: health({ droppedPct: 2.1, droppedWarnPct: 2 }) }))).toEqual([
      'dropping',
      'live',
    ])
  })

  it.each<ObsConnection>(['connected', 'off', 'connecting', 'auth-failed'])(
    'has nothing set when not live, whatever else OBS says (%s)',
    (connection) => {
      const worst = health({ stalled: true, droppedPct: 9 })
      const state = obs({
        connection,
        streaming: false,
        reconnecting: true,
        mic: muted,
        health: worst,
      })
      expect(set(state)).toEqual([])
    },
  )
})
