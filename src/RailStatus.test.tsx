import { render, screen } from '@testing-library/react'
import { describe, it } from 'vitest'
import { expectColourHeld } from '../tests/badge'
import type { ObsState } from './api'
import { RailStatus } from './RailStatus'

const obs = (extra: Partial<ObsState>): ObsState => ({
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
  mic: null,
  desktop: null,
  health: null,
  ...extra,
})

describe('RailStatus', () => {
  it.each<[string, Partial<ObsState>]>([
    ['Live', {}],
    ['Reconnecting', { reconnecting: true }],
    ['Stream dropped', { streaming: false, streamDropped: true }],
  ])('keeps the "%s" colour under the mouse', (text, state) => {
    render(<RailStatus obs={obs(state)} />)
    expectColourHeld(screen.getByText(text))
  })
})
