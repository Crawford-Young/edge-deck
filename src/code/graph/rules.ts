import type { AgentState, GraphAgent, Island } from '../types'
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

/**
 * The library draws a round node's halo one `haloWidth` off the disc and one wide (ui 0.57); a
 * dense dot's is nearer (no offset; one halo width in forced colors), so this bounds it too.
 */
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

/** The library ring's own gap between its disc and its name (`gap-2`), flow px. */
export const RING_GAP_PX = 8

/**
 * Normal look: how much further a halo-drawing node's label hangs below the ring's own gap, flow
 * px, so it clears the halo's reach by LABEL_GAP_PX; 0 at zoom 1, where the two agree. Applied
 * once, between the disc and the name (not the name and the detail line under it).
 */
export const haloLabelExtraPx = (haloWidth: number): number =>
  denseLabelGapPx(haloWidth) - RING_GAP_PX

/**
 * Dense look: the widest a root's label draws, flow px, at any zoom; a longer name is
 * ellipsised. At a fit near MIN_DENSE_FIT_ZOOM that is about 96px on screen.
 */
export const DENSE_ROOT_LABEL_MAX_PX = 288
/** Dense look: the widest a hub's label draws, flow px; it only shows at natural size. */
export const DENSE_HUB_LABEL_MAX_PX = 160

/** Dense look: the widest a named node's label draws, flow px, at any zoom. */
const denseLabelMaxPx = (depth: number): number =>
  depth === 0 ? DENSE_ROOT_LABEL_MAX_PX : DENSE_HUB_LABEL_MAX_PX

/** The line a named local agent that needs you draws under its name. */
export const NEEDS_YOU_TAG = 'needs you'
/** The line a named blocked cloud session draws under its title. */
export const BLOCKED_TAG = 'blocked'

/** What a node is called: its role, else its agent name, else its kind. */
export const agentLabel = (agent: GraphAgent): string => agent.role ?? agent.name ?? agent.kind

/**
 * Per-character advance bounds for the label font (weight 600), em. Every printable ASCII glyph
 * is at most its tier's in Geist, which the app draws, and in the system-ui fallbacks: Inter
 * SemiBold, DejaVu Sans Bold, Liberation Sans Bold, FreeSans Bold and Carlito Bold (Chromium
 * canvas, 2026-12). The narrow tier's widest is 0.5 (a backtick), the middle's 0.733 (`P`),
 * every other ASCII glyph's 1.104 (`W`). Geist's `/` is 0.508, so it sits in the middle tier.
 * DejaVu Sans Bold is the widest fallback on nearly every glyph. Anything past ASCII counts
 * 1.5 em (CJK is 1 em); a wider glyph is ellipsised, never drawn past its room.
 */
const NARROW_GLYPHS = " !'(),-.:;I[\\]`fijlrt|"
const NARROW_EM = 0.5
const MID_GLYPHS = '"$*/0123456789?EFJLPSTYZ_abcdeghknopqsuvxyz{}'
const MID_EM = 0.75
const WIDE_EM = 1.125
const NON_ASCII_EM = 1.5
const LAST_ASCII = 0x7e

const glyphEm = (c: string): number => {
  if (NARROW_GLYPHS.includes(c)) return NARROW_EM
  if (MID_GLYPHS.includes(c)) return MID_EM
  return (c.codePointAt(0) as number) <= LAST_ASCII ? WIDE_EM : NON_ASCII_EM
}

/** An upper bound on `text`'s width drawn unscaled in the dense label font, px. */
export const labelTextPx = (text: string): number => {
  let em = 0
  for (const c of text) em += glyphEm(c)
  return em * LABEL_FONT_PX
}

/** The label's scale at the lowest zoom it shows: a root's at the fit floor, a hub's natural. */
const roomScale = (depth: number): number => (depth === 0 ? labelScale(MIN_DENSE_FIT_ZOOM) : 1)

/** Room a dense root's or hub's label takes beside and below its disc, flow px. */
export interface DenseLabelRoom {
  /** Full width, centred on the disc. */
  readonly width: number
  /** From the disc's bottom edge. */
  readonly below: number
}

/**
 * The room a dense root's or hub's label takes, flow px, at the lowest zoom it shows (a root at
 * MIN_DENSE_FIT_ZOOM, a hub at DENSE_ALL_LABELS_ZOOM), where it is widest and tallest: its name
 * and its web's `tag` line under the halo. The tag and halo are kept whether it waits or not, so
 * a wait never re-lays out. The width is the wider estimated line (`labelTextPx`), capped at the
 * depth's maximum.
 */
export const denseLabelRoom = (name: string, depth: number, tag: string): DenseLabelRoom => {
  const scale = roomScale(depth)
  const zoom = depth === 0 ? MIN_DENSE_FIT_ZOOM : DENSE_ALL_LABELS_ZOOM
  const text = Math.max(labelTextPx(name), labelTextPx(tag))
  return {
    width: Math.min(text * scale, denseLabelMaxPx(depth)),
    below: denseLabelGapPx(haloWidthPx(zoom)) + 2 * LABEL_FONT_PX * LABEL_LINE_HEIGHT * scale,
  }
}

/**
 * A dense label line's unscaled max-width at `scale`, px: from the zoom its room was sized at in,
 * it draws as wide as `roomWidth` and no wider. Below the fit floor, where a root's label keeps
 * growing, it keeps its floor width until that reaches the root cap, never past it.
 */
export const denseLabelLineMaxPx = (roomWidth: number, depth: number, scale: number): number =>
  Math.min(roomWidth / Math.min(scale, roomScale(depth)), denseLabelMaxPx(depth) / scale)

export const nodeSizePx = (depth: number, dense: boolean): number => {
  if (!dense) return depth === 0 ? ROOT_NODE_PX : DEFAULT_NODE_PX
  return Math.max(DENSE_MIN_NODE_PX, DENSE_ROOT_NODE_PX - depth * DENSE_SHRINK_PER_DEPTH_PX)
}

export const isHub = (childCount: number): boolean => childCount >= HUB_CHILD_COUNT

/** A root or a hub: the only nodes a dense web ever names. */
export const isRootOrHub = (depth: number, childCount: number): boolean =>
  depth === 0 || isHub(childCount)

/**
 * How a node stacks. In the dense look names hang over neighbouring discs, so a root (the one
 * node named at every zoom) sits above hubs, and hubs above the rest; the normal look keeps
 * labels apart and stacks every node alike.
 */
export const nodeZIndex = (depth: number, childCount: number, dense: boolean): number => {
  if (!dense) return 0
  if (depth === 0) return 2
  return isHub(childCount) ? 1 : 0
}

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

/**
 * Forced-colours mode repaints the library's dense disc (a background only) as Canvas and drops
 * its needs-you halo (a box shadow), so both are redrawn in system colours, which it keeps.
 * The halo is an outline on the disc; the focus outline, on the node, moves out past it.
 */
export const DENSE_FORCED_COLORS = [
  'forced-colors:[&>[data-slot=dot]]:bg-[color:CanvasText]',
  'forced-colors:data-[state=idle]:[&>[data-slot=dot]]:bg-[color:GrayText]',
  'forced-colors:data-[state=done]:[&>[data-slot=dot]]:bg-[color:GrayText]',
  'forced-colors:data-[state=needs-you]:[&>[data-slot=dot]]:outline-solid',
  'forced-colors:data-[state=needs-you]:[&>[data-slot=dot]]:outline-[length:var(--agent-node-halo,2px)]',
  'forced-colors:data-[state=needs-you]:[&>[data-slot=dot]]:outline-offset-[var(--agent-node-halo,2px)]',
  'forced-colors:data-[state=needs-you]:[&>[data-slot=dot]]:outline-[color:CanvasText]',
  'forced-colors:data-[state=needs-you]:focus-visible:outline-offset-[calc(2*var(--agent-node-halo,2px)+2px)]',
].join(' ')
