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
 * The auto-fit both agent webs share: a new `fit` (a layout change) re-frames the view until the
 * user moves it (a pan, wheel, pinch, drag, cluster or tap zoom); `refit` frames it again and
 * turns auto-fit back on. Spread `onMoveStart` / `onMove` onto the flow and call `stop` for every
 * other user move.
 *
 * React Flow hands d3-zoom's source event to onMove: the DOM event (pointer, wheel, touch) for a
 * user gesture, null for fitView / setCenter (@xyflow/system src/xypanzoom/eventhandler.ts,
 * createPanZoomStartHandler / createPanZoomHandler). onMoveStart only records where the press
 * began: with `paneDragThreshold={0}` the pan starts on pointer down before anything moves (a
 * larger threshold would start it, and onMoveStart, on the first move past it), so a still tap
 * would count if it disarmed. onMove fires on every pointer move, so a jittery tap would count
 * too; it disarms once the pointer has travelled TAP_SLOP_PX from the press, or at once for a
 * wheel or a second finger (no tap reading).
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
