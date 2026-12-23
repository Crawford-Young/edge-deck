import { useEffect, useState } from 'react'
import {
  obsState,
  onObsState,
  onTwitchState,
  twitchState,
  type ObsState,
  type TwitchState,
} from '../api'

type Subscribe<T> = (cb: (value: T) => void) => Promise<() => void>

/**
 * A backend state kept current by its event: subscribe first, then read, so no
 * change slips between; a read that lands after an event is stale and dropped.
 * A failed read keeps the current value. `subscribe` and `read` must be stable.
 */
export function useLive<T>(subscribe: Subscribe<T>, read: () => Promise<T>, initial: T): T {
  const [value, setValue] = useState(initial)

  useEffect(() => {
    let active = true
    let unlisten: (() => void) | undefined
    let seen = false
    const apply = (v: T) => {
      if (active) setValue(v)
    }
    void subscribe((v) => {
      seen = true
      apply(v)
    }).then(
      (fn) => {
        if (!active) return fn()
        unlisten = fn
        read().then(
          (v) => {
            if (!seen) apply(v)
          },
          () => {},
        )
      },
      () => {
        // No live events: still read once.
        if (active) read().then(apply, () => {})
      },
    )
    return () => {
      active = false
      unlisten?.()
    }
  }, [subscribe, read])

  return value
}

/** Before the first read: OBS's state is not known yet. */
export const OBS_CONNECTING: ObsState = {
  connection: 'connecting',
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

/** Before the first read: saved tokens may still be validating. */
export const TWITCH_CHECKING: TwitchState = {
  auth: { status: 'checking' },
  chat: [],
  events: [],
  viewers: null,
  refused: [],
}

/** The backend's OBS state, kept current by `obs-state` events. */
export function useObs(): ObsState {
  return useLive(onObsState, obsState, OBS_CONNECTING)
}

/** The backend's Twitch state, kept current by `twitch-state` events. */
export function useTwitch(): TwitchState {
  return useLive(onTwitchState, twitchState, TWITCH_CHECKING)
}
