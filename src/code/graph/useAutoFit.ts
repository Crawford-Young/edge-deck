import { useReactFlow, type FitViewOptions } from '@xyflow/react'
import { useEffect, useRef } from 'react'
import { VIEW_ANIMATION_MS } from './AgentWeb'
import type { Point } from './layout'
import { isTapJitter } from './rules'

/** Where a one-pointer press sits on screen; null for a wheel or a multi-touch, which are never taps. */
const pointOf = (event: MouseEvent | TouchEvent): Point | null => {
  if ('touches' in event) {
    const [only, ...rest] = Array.from(event.touches)
    return only && rest.length === 0 ? { x: only.clientX, y: only.clientY } : null
  }
  return event.type === 'wheel' ? null : { x: event.clientX, y: event.clientY }
}

/**
 * The web's auto-fit, as AgentWeb's inline one: a new `fit` (a layout change) re-frames the view
 * until the user moves it (a pan, wheel, pinch, drag, cluster or tap zoom; a press within
 * TAP_SLOP_PX is a tap and keeps it on); `refit` frames it again and turns auto-fit back on.
 * Spread `onMoveStart` / `onMove` onto the flow and call `stop` for every other user move.
 * React Flow hands d3-zoom's source event to them: a DOM event for a user gesture, null when the
 * library moves the view itself (see AgentWeb's note).
 */
export function useAutoFit(fit: FitViewOptions) {
  const { fitView } = useReactFlow()
  const armed = useRef(true)
  const fitted = useRef(fit)
  const pressStart = useRef<Point | null>(null)

  // The mount fit is the flow's `fitView` prop, so only later layouts land here.
  useEffect(() => {
    if (fitted.current === fit) return
    fitted.current = fit
    if (armed.current) void fitView({ ...fit, duration: VIEW_ANIMATION_MS })
  }, [fit, fitView])

  return {
    onMoveStart: (event: MouseEvent | TouchEvent | null) => {
      pressStart.current = event === null ? null : pointOf(event)
    },
    onMove: (event: MouseEvent | TouchEvent | null) => {
      if (event === null) return
      const at = pointOf(event)
      const from = pressStart.current
      if (at === null || from === null || !isTapJitter(from, at)) armed.current = false
    },
    stop: () => {
      armed.current = false
    },
    refit: () => {
      armed.current = true
      void fitView({ ...fit, duration: VIEW_ANIMATION_MS })
    },
  }
}
