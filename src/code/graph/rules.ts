import type { AgentState, Island } from '../types'
import type { Point } from './layout'

/** The web is dense when the total agent count is strictly greater than this. */
export const DENSE_NODE_COUNT = 24
/** An agent with at least this many children is a hub. */
export const HUB_CHILD_COUNT = 3
/** Smallest touch target, px. */
export const MIN_TAP_PX = 96
/** A press that stays within this distance of where it began is a tap, not a pan, px. */
export const TAP_SLOP_PX = 8
/** Root node diameter, px; matches AgentNodeRing. */
export const ROOT_NODE_PX = 120
/** Every non-root node diameter in the normal look, px. */
export const DEFAULT_NODE_PX = 96
/** Dense look: the root's diameter, px. */
export const DENSE_ROOT_NODE_PX = 84
/** Dense look: diameter lost per depth step, px. */
export const DENSE_SHRINK_PER_DEPTH_PX = 12
/** Dense look: no node is smaller than this, px. */
export const DENSE_MIN_NODE_PX = 48
/** Dense look: a label's font size in flow units, px. */
export const LABEL_FONT_PX = 18
/** Dense look: a label is never drawn smaller than this on screen, px. */
export const MIN_LABEL_SCREEN_PX = 16
/** Dense look: a label line's height, as a multiple of its font size. */
export const LABEL_LINE_HEIGHT = 1.5
/** Dense look: space between a disc and the label under it, flow px. */
export const LABEL_GAP_PX = 4
/**
 * Dense look: the lowest zoom a whole-web fit should need. At it the smallest disc is as tall on
 * screen as the smallest label (16px), so every agent's state still reads at a glance.
 */
export const MIN_DENSE_FIT_ZOOM = MIN_LABEL_SCREEN_PX / DENSE_MIN_NODE_PX
/**
 * Dense look: from this zoom hubs show their names too (leaves never do). It is 16/18, the zoom
 * at which an 18px label is already 16px on screen, so from here labels draw at their natural
 * size. Below it a label would need `labelScale` enlargement to stay readable, and enlarged
 * labels pile up, so only roots keep theirs there.
 */
export const DENSE_ALL_LABELS_ZOOM = MIN_LABEL_SCREEN_PX / LABEL_FONT_PX

/**
 * The needs-you halo's on-screen width, px, at every zoom. The library draws it `haloWidth` flow
 * px wide (and as far off the disc), so a fixed flow width thins to nothing at a whole-web fit.
 */
export const HALO_SCREEN_PX = 2

export interface WebCounts {
  readonly total: number
  readonly working: number
  readonly finished: number
  readonly depth: number
}

export const isDense = (total: number): boolean => total > DENSE_NODE_COUNT

/** Agent id -> number of children, within the island; unknown ids are ignored. */
export const childCounts = (island: Island): ReadonlyMap<number, number> => {
  const counts = new Map<number, number>(island.agents.map((a) => [a.id, 0]))
  for (const edge of island.edges) {
    const n = counts.get(edge.parent)
    if (n !== undefined && counts.has(edge.child)) counts.set(edge.parent, n + 1)
  }
  return counts
}

/** Whether a pointer that began at `from` and is now at `to` is still within a tap's slop. */
export const isTapJitter = (from: Point, to: Point): boolean =>
  Math.hypot(to.x - from.x, to.y - from.y) < TAP_SLOP_PX

export const isTappable = (sizePx: number, zoom: number): boolean => sizePx * zoom >= MIN_TAP_PX

/** Label scale at `zoom`: 1 when the label is legible, else exactly enough to reach the minimum. */
export const labelScale = (zoom: number): number =>
  zoom >= DENSE_ALL_LABELS_ZOOM ? 1 : MIN_LABEL_SCREEN_PX / (LABEL_FONT_PX * zoom)

/** The `haloWidth`, flow px, that draws the needs-you halo HALO_SCREEN_PX wide at `zoom`. */
export const haloWidthPx = (zoom: number): number => HALO_SCREEN_PX / zoom

/** The library draws the halo's ring one `haloWidth` off the disc and one wide (ui 0.41). */
const HALO_REACH_WIDTHS = 2

/** How far the needs-you halo reaches past the disc at `zoom`, flow px. */
export const haloReachPx = (zoom: number): number => HALO_REACH_WIDTHS * haloWidthPx(zoom)

/**
 * Dense look: the space between a disc and the label under it, flow px. A node drawing the halo
 * (`haloWidth` set) hangs its label LABEL_GAP_PX past the halo's reach, so the outline never runs
 * under its own name.
 */
export const denseLabelGapPx = (haloWidth: number | undefined): number =>
  LABEL_GAP_PX + HALO_REACH_WIDTHS * (haloWidth ?? 0)

/**
 * Dense look: the widest a root's label draws, flow px, at every zoom; a longer name is
 * ellipsised. The label is enlarged below DENSE_ALL_LABELS_ZOOM, so its unscaled width is capped
 * at this over `labelScale`: it never leaves the room the layout keeps for it, at whatever zoom.
 * At a fit near MIN_DENSE_FIT_ZOOM that is about 96px on screen.
 */
export const DENSE_ROOT_LABEL_MAX_PX = 288
/** Dense look: the widest a hub's label draws, flow px; it only shows at natural size. */
export const DENSE_HUB_LABEL_MAX_PX = 160

/** Dense look: the widest a named node's label draws, flow px, at every zoom. */
export const denseLabelMaxPx = (depth: number): number =>
  depth === 0 ? DENSE_ROOT_LABEL_MAX_PX : DENSE_HUB_LABEL_MAX_PX

export const nodeSizePx = (depth: number, dense: boolean): number => {
  if (!dense) return depth === 0 ? ROOT_NODE_PX : DEFAULT_NODE_PX
  return Math.max(DENSE_MIN_NODE_PX, DENSE_ROOT_NODE_PX - depth * DENSE_SHRINK_PER_DEPTH_PX)
}

export const isHub = (childCount: number): boolean => childCount >= HUB_CHILD_COUNT

/** A root or a hub: the only nodes a dense web ever names. */
export const isRootOrHub = (depth: number, childCount: number): boolean =>
  depth === 0 || isHub(childCount)

/** What a dense node draws under its disc: nothing, its name, or its name and "needs you". */
export type DenseLabel = 'none' | 'name' | 'name-and-tag'

/**
 * The dense label at `zoom`. A root is named at every zoom (enlarged by `labelScale` below
 * DENSE_ALL_LABELS_ZOOM), a hub from that zoom, a leaf never. A named node that needs you says
 * so under its name; an unnamed one shows it only through the ring's needs-you state.
 */
export const denseLabel = (
  depth: number,
  hub: boolean,
  state: AgentState,
  zoom: number,
): DenseLabel => {
  const named = depth === 0 || (hub && zoom >= DENSE_ALL_LABELS_ZOOM)
  if (!named) return 'none'
  return state === 'needs_you' ? 'name-and-tag' : 'name'
}

export const webCounts = (islands: readonly Island[]): WebCounts => {
  let total = 0
  let working = 0
  let finished = 0
  let depth = 0
  for (const island of islands) {
    for (const agent of island.agents) {
      total += 1
      if (agent.state === 'working') working += 1
      if (agent.state === 'done') finished += 1
      depth = Math.max(depth, agent.depth)
    }
  }
  return { total, working, finished, depth }
}

/** Unique across islands; the length prefix keeps the join unambiguous. */
export const nodeKey = (sessionId: string, agentId: number): string =>
  `${sessionId.length}:${sessionId}:${agentId}`
