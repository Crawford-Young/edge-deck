export type Setup = 'stream' | 'code'

export interface SetupsState {
  /** The setup currently shown. */
  selected: Setup
  /** The setup last chosen by tap: restored on launch, returned to when a stream ends. */
  resting: Setup
  streaming: boolean
}

export const DEFAULT_SETUP: Setup = 'code'

export function isSetup(value: unknown): value is Setup {
  return value === 'stream' || value === 'code'
}

export function initialState(resting: Setup): SetupsState {
  return { selected: resting, resting, streaming: false }
}

/** A tap is always respected, including during a stream. */
export function tap(state: SetupsState, setup: Setup): SetupsState {
  return { ...state, selected: setup, resting: setup }
}

/**
 * A stream starting shows the Stream setup, which stays until the stream is over and, if it
 * was dropped, until that alarm is dismissed. A report that changes nothing returns the same state.
 */
export function obs(state: SetupsState, streaming: boolean, dropped = false): SetupsState {
  const selected =
    streaming && !state.streaming ? 'stream' : streaming || dropped ? state.selected : state.resting
  if (streaming === state.streaming && selected === state.selected) return state
  return { ...state, streaming, selected }
}
