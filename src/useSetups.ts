import { useCallback, useEffect, useReducer } from 'react'
import { obsState, onObsState, type ObsState } from './api'
import {
  DEFAULT_SETUP,
  initialState,
  isSetup,
  obs,
  tap,
  type Setup,
  type SetupsState,
} from './setups'

const STORAGE_KEY = 'edge-deck.setup'

type Action = { type: 'tap'; setup: Setup } | { type: 'obs'; streaming: boolean; dropped: boolean }

function reduce(state: SetupsState, action: Action): SetupsState {
  return action.type === 'tap'
    ? tap(state, action.setup)
    : obs(state, action.streaming, action.dropped)
}

function readResting(): Setup {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    return isSetup(stored) ? stored : DEFAULT_SETUP
  } catch {
    return DEFAULT_SETUP
  }
}

export function useSetups(): { selected: Setup; select: (setup: Setup) => void } {
  const [state, dispatch] = useReducer(reduce, undefined, () => initialState(readResting()))

  useEffect(() => {
    let active = true
    let unlisten: (() => void) | undefined
    const apply = ({ streaming, streamDropped: dropped }: ObsState) => {
      if (active) dispatch({ type: 'obs', streaming, dropped })
    }
    // Subscribe first, then read; a read that lands after an event is stale and dropped.
    let seen = false
    void onObsState((s) => {
      seen = true
      apply(s)
    }).then((fn) => {
      if (!active) return fn()
      unlisten = fn
      obsState().then(
        (s) => {
          if (!seen) apply(s)
        },
        () => {},
      )
    })
    return () => {
      active = false
      unlisten?.()
    }
  }, [])

  const select = useCallback((setup: Setup) => {
    dispatch({ type: 'tap', setup })
    try {
      localStorage.setItem(STORAGE_KEY, setup)
    } catch {
      // storage unavailable: the tap still applies for this session
    }
  }, [])

  return { selected: state.selected, select }
}
