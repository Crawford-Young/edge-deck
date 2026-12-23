import { forceCollide, forceLink, forceManyBody, forceSimulation } from 'd3-force'
import type { SimulationLinkDatum, SimulationNodeDatum } from 'd3-force'
import type { GraphAgent, Island } from '../types'
import { detCos, detSin } from './trig'
import {
  DEFAULT_NODE_PX,
  HALO_SCREEN_PX,
  MIN_DENSE_FIT_ZOOM,
  NEEDS_YOU_TAG,
  ROOT_NODE_PX,
  agentLabel,
  childCounts,
  denseLabelRoom,
  haloReachPx,
  isDense,
  isHub,
  isRootOrHub,
  nodeKey,
  nodeSizePx,
  type DenseLabelRoom,
} from './rules'

/** Normal look: synchronous simulation ticks per new island that shares the pane. */
export const SETTLE_TICKS = 300
/** Minimum horizontal space between two islands' bounds, px. */
export const ISLAND_GAP_PX = 160
/**
 * Dense look: minimum space between two islands' bounds, beside or between rows, px. A many-island
 * web is as wide as its gaps let it be; this still keeps the two cluster targets' 48px pads
 * (`CLUSTER_PAD_PX`) 16px apart.
 */
export const DENSE_ISLAND_GAP_PX = 112
/**
 * Normal look: the lowest zoom the layout keeps a needs-you halo clear of its own label and of
 * neighbouring discs (#62). The halo reaches `haloReachPx(zoom)` past its disc, further the
 * further out the view (40px at MIN_ZOOM). 1/6 is where the old 24px gap ran out and the fit of a
 * normal web usually lands above it; many sessions in the one-row packing do not (24 single-agent
 * sessions fit at 0.11, 12 pairs at 0.14, where the reach is 29px against the 26px gap, under one
 * screen px of overlap). Reserving the reach at MIN_ZOOM would spread every web for a view few
 * take. Below this zoom the halo's reach can outgrow the room.
 */
export const NORMAL_HALO_ZOOM = 1 / 6
/**
 * Normal look: how far a node's label block (role, charge, state, cost) hangs below its disc,
 * flow px. Measured live: the ring button is about 230 x 223 around a 120 px root disc.
 */
export const LABEL_BELOW_PX = 103 + (haloReachPx(NORMAL_HALO_ZOOM) - haloReachPx(1))
/** Normal look: how far a node's label block reaches past each side of its disc, flow px. */
export const LABEL_SIDE_PX = 55
/** Normal look: extra clearance around each node's disc in the collide force, px. */
export const COLLIDE_GAP_PX = haloReachPx(NORMAL_HALO_ZOOM) + HALO_SCREEN_PX
/**
 * Dense look: clearance a placed disc keeps from every other, px. The layout runs once,
 * not per zoom, and the needs-you halo reaches `haloReachPx(zoom)` past its disc, further the
 * further out the view. This counts its reach at MIN_DENSE_FIT_ZOOM, the lowest zoom a whole-web
 * fit is sized to land on, plus a halo's width at zoom 1, so from that zoom in no halo touches a
 * neighbouring disc. Reserving the reach at MIN_ZOOM instead would push every fit far below the
 * floor, where the reach only grows.
 */
export const DENSE_COLLIDE_GAP_PX = haloReachPx(MIN_DENSE_FIT_ZOOM) + HALO_SCREEN_PX
/** Extra link length beyond the two radii, px. */
export const LINK_SLACK_PX = 48
/** Link length: the largest pair of radii (root + child) plus the slack, px. */
export const LINK_DISTANCE_PX = ROOT_NODE_PX / 2 + DEFAULT_NODE_PX / 2 + LINK_SLACK_PX
/** Many-body repulsion strength (negative repels). */
export const CHARGE_STRENGTH = -400
/**
 * d3's default alpha decay, `1 - Math.pow(0.001, 1 / 300)`, as a literal: `Math.pow` is
 * engine-approximated, so the settle must not depend on it.
 */
const ALPHA_DECAY = 0.02276277904418933
/** Collide force iterations per tick. */
export const COLLIDE_ITERATIONS = 4
/** Footprint force passes per tick. */
export const FOOTPRINT_ITERATIONS = 2
/** Spiral spacing of the deterministic start positions, px. */
export const SPIRAL_STEP_PX = 60
/** Golden angle, radians; spreads start positions evenly. */
export const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))
/** A gap or a disc's room short by no more than this is float noise, not overlap, px. */
const PACK_TOLERANCE_PX = 1e-6
/** How finely a search for a clear spot spirals out, flow px. */
const PLACE_STEP_PX = 7
/**
 * A newcomer may sit this many times as far from its parent as the nearest clear spot, to be
 * nearer the island's middle (`fromMiddle`): without it a chain of agents grows into a line.
 */
const PLACE_SLACK = 2.25
/**
 * Dense look: the same, wider. A worker of a big star may then reach the pane's far sides (2.7
 * times as wide as tall) while the nearest clear spots are above and below.
 */
const DENSE_PLACE_SLACK = 3
/**
 * Dense look: how much wider than tall new agents may make islands that share the pane. The one
 * whose rows fit largest wins: taller islands go more to a row, wide ones stack in more rows.
 */
const SHARED_ASPECTS = [0.8, 1.7]
/**
 * Normal look: the same, for new islands placed one agent at a time in the row. The simulation, which
 * grows them round, is tried too: without it some webs fit up to a quarter smaller.
 */
const ROW_ASPECTS = [0.6, 0.9, 1.7]
/**
 * Normal sessions sharing the row: a newcomer's spot may fit the web this much smaller than its best
 * spot would, to be nearer its island's middle.
 */
const PLACE_FIT_SLACK = 0.01
/**
 * Dense look: how many times over growing an island's longer side counts when a covered disc can
 * only move by growing it (`uncover`). A long side is what drops a many-island web below the floor.
 */
const LONG_SIDE_WEIGHT = 10
/**
 * Dense look: how far out a covered disc searches spot by spot, flow px. An island whose diagonal
 * is longer is then tried only along its edges, so a big one re-hung at once cannot stall the view.
 */
const UNCOVER_REACH_PX = 700
/** Dense look: the side of a hit-test cell (`gridOf`): no two workers' discs clash further apart. */
const GRID_CELL_PX = nodeSizePx(1, true) + DENSE_COLLIDE_GAP_PX
/** Hit-test cells per row of keys (`cellKey`); islands are far narrower than that. */
const GRID_ROW = 2 ** 20
/** From a cell's key to its own and its neighbours', itself first: a hit is likeliest there. */
const NEIGHBOUR_KEYS = [0, -1, 1].flatMap((x) => [0, -1, 1].map((y) => x * GRID_ROW + y))

export interface Point {
  readonly x: number
  readonly y: number
}

export interface Bounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface IslandLayout {
  readonly sessionId: string
  readonly positions: ReadonlyMap<string, Point>
  /** What the island draws: every disc and its label (in the dense look, roots' and hubs'). */
  readonly bounds: Bounds
}

export interface LayoutOptions {
  previous?: ReadonlyMap<string, Point>
  dense?: boolean
  /** The line a named node draws under its name when it waits; NEEDS_YOU_TAG by default. */
  tag?: string
}

/** `Math.hypot` and `Math.pow` are engine-approximated; a product is the same on every engine. */
const squared = (x: number): number => x * x

interface SimNode extends SimulationNodeDatum {
  id: number
  depth: number
  radius: number
  /** How far the node's label reaches below its disc, flow px. */
  below: number
  /** How far the node's disc or label reaches either side of its centre, flow px. */
  halfWidth: number
  key: string
  x: number
  y: number
}

/**
 * Dense bounds count a root's or hub's label at its widest and tallest, a needs-you label
 * included, so a state change never needs a re-layout (leaves are never labelled).
 */
const boundsOf = (nodes: readonly SimNode[]): Bounds => {
  if (nodes.length === 0) return { x: 0, y: 0, width: 0, height: 0 }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.halfWidth)
    minY = Math.min(minY, n.y - n.radius)
    maxX = Math.max(maxX, n.x + n.halfWidth)
    maxY = Math.max(maxY, n.y + n.radius + n.below)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/**
 * Normal look: how far two footprints (disc plus label block, padded by half COLLIDE_GAP_PX)
 * overlap on each axis, and `b`'s offset from `a`; they intersect only when both overlaps are
 * positive.
 */
const footprintOverlap = (
  a: SimNode,
  b: SimNode,
): { readonly ox: number; readonly oy: number; readonly dx: number; readonly dy: number } => {
  const dx = b.x - a.x
  // Each footprint's centre sits half a label block below its disc's, so the offset is the discs'.
  const dy = b.y - a.y
  const radii = a.radius + b.radius + COLLIDE_GAP_PX
  return {
    ox: radii + 2 * LABEL_SIDE_PX - Math.abs(dx),
    oy: radii + LABEL_BELOW_PX - Math.abs(dy),
    dx,
    dy,
  }
}

/**
 * Normal look: a force that keeps every pair of nodes' footprints from intersecting. It pushes
 * both along the axis of smaller overlap.
 */
const footprintForce = (nodes: readonly SimNode[]): (() => void) => {
  return () => {
    for (let i = 0; i < FOOTPRINT_ITERATIONS; i++) {
      nodes.forEach((a, ai) => {
        for (const b of nodes.slice(ai + 1)) {
          const { ox, oy, dx, dy } = footprintOverlap(a, b)
          if (ox <= 0 || oy <= 0) continue
          const alongX = ox < oy
          const shift = (alongX ? ox : oy) / 2
          const sign = (alongX ? dx : dy) >= 0 ? 1 : -1
          if (alongX) {
            a.x -= sign * shift
            b.x += sign * shift
          } else {
            a.y -= sign * shift
            b.y += sign * shift
          }
        }
      })
    }
  }
}

/** Dense look: whether `node`'s disc reaches into the label room of `root`, a depth-0 node. */
const isUnderName = (node: SimNode, root: SimNode): boolean => {
  if (root.depth !== 0) return false
  const top = root.y + root.radius
  const x = Math.min(Math.max(node.x, root.x - root.halfWidth), root.x + root.halfWidth)
  const y = Math.min(Math.max(node.y, top), top + root.below)
  return squared(node.x - x) + squared(node.y - y) < squared(node.radius)
}

/**
 * Whether two nodes keep clear of each other. Normal look: their footprints don't intersect.
 * Dense look: their discs keep DENSE_COLLIDE_GAP_PX and neither is under a root's name.
 */
const areClear = (a: SimNode, b: SimNode, dense: boolean): boolean => {
  if (!dense) {
    const { ox, oy } = footprintOverlap(a, b)
    return ox <= 0 || oy <= 0
  }
  const apart = a.radius + b.radius + DENSE_COLLIDE_GAP_PX
  return (
    squared(a.x - b.x) + squared(a.y - b.y) >= squared(apart) &&
    !isUnderName(a, b) &&
    !isUnderName(b, a)
  )
}

/** How much wider than tall the Agents pane is. */
const paneAspect = (): number => DENSE_FIT_VIEW_PX.width / DENSE_FIT_VIEW_PX.height

/**
 * How far a spot is from an island's middle, height counting `aspect` times as much as width: an
 * island that grows by it becomes that much wider than tall. Dense look: the longer of the two, so
 * the island fills a box, as the pane is. Normal look: the distance, squared, so it grows round.
 */
const fromMiddle = (spot: Point, middle: Point, { dense, aspect }: Placing): number => {
  const across = spot.x - middle.x
  const down = (spot.y - middle.y) * aspect
  return dense ? Math.max(Math.abs(across), Math.abs(down)) : squared(across) + squared(down)
}

/**
 * Normal look: the zoom a whole-web fit lands on with an island of bounds `box` in one row with
 * `others`.
 */
const rowFitZoom = (box: Bounds, others: readonly Bounds[]): number => {
  const row = [box, ...others]
  return fitZoom(
    row.reduce((sum, b) => sum + b.width, 0) + others.length * ISLAND_GAP_PX,
    Math.max(...row.map(bottomOf)) - Math.min(...row.map((b) => b.y)),
  )
}

/** A dense root's or hub's label room for `agent`; null for a node the dense look never names. */
const denseRoomOf = (agent: GraphAgent, childCount: number, tag: string): DenseLabelRoom | null =>
  isRootOrHub(agent.depth, childCount) ? denseLabelRoom(agentLabel(agent), agent.depth, tag) : null

/** The room a node's label takes below and beside its disc, in the look's rules. */
const labelRoom = (
  agent: GraphAgent,
  radius: number,
  dense: boolean,
  childCount: number,
  tag: string,
): Pick<SimNode, 'below' | 'halfWidth'> => {
  if (!dense) return { below: LABEL_BELOW_PX, halfWidth: radius + LABEL_SIDE_PX }
  const room = denseRoomOf(agent, childCount, tag)
  if (room === null) return { below: 0, halfWidth: radius }
  return { below: room.below, halfWidth: Math.max(radius, room.width / 2) }
}

/**
 * Only what moves nodes or changes an island's room: membership, depths, edges, the look and, in
 * the dense look, each root's and hub's label room (from its name; the tag is always kept). No
 * state, cost or leaf's name re-lays out.
 */
export const layoutKey = (
  islands: readonly Island[],
  dense: boolean,
  tag: string = NEEDS_YOU_TAG,
): string =>
  JSON.stringify([
    dense,
    islands.map((i) => {
      const counts = childCounts(i)
      return [
        i.sessionId,
        i.agents.map((a) => [
          a.id,
          a.depth,
          dense ? denseRoomOf(a, counts.get(a.id) as number, tag) : null,
        ]),
        i.edges.map((e) => [e.parent, e.child]),
      ]
    }),
  ])

const positionsOf = (nodes: readonly SimNode[]): Map<string, Point> =>
  new Map(nodes.map((n) => [n.key, { x: n.x, y: n.y }]))

/** A point of the search spiral round (0, 0), and how far out it is. */
interface SpiralStep extends Point {
  readonly out: number
}

const spiralStep = (step: number): SpiralStep => {
  const out = PLACE_STEP_PX * Math.sqrt(step)
  const angle = step * GOLDEN_ANGLE
  return { x: out * detCos(angle), y: out * detSin(angle), out }
}

/** The spiral as far out as a search has walked it, nearest first. */
const SPIRAL: SpiralStep[] = []

/** The spiral's nth point, worked out once: every search walks the same spiral. */
const spiralAt = (step: number): SpiralStep => (SPIRAL[step] ??= spiralStep(step))

/**
 * Whether a spot is within 2 x LINK_DISTANCE_PX of the box around some nodes' centres; never when
 * there are none.
 */
const isNear = (nodes: readonly SimNode[]): ((spot: Point) => boolean) => {
  const xs = nodes.map((n) => n.x)
  const ys = nodes.map((n) => n.y)
  const [left, right] = [Math.min(...xs), Math.max(...xs)]
  const [top, bottom] = [Math.min(...ys), Math.max(...ys)]
  return ({ x, y }) =>
    squared(Math.max(left - x, 0, x - right)) + squared(Math.max(top - y, 0, y - bottom)) <=
    squared(2 * LINK_DISTANCE_PX)
}

/** How a newcomer's clear spots are ranked. */
interface Placing {
  readonly dense: boolean
  /** How much wider than tall the island grows (`fromMiddle`). */
  readonly aspect: number
  /** Normal sessions sharing the row: the zoom the web fits at with the island's bounds this. */
  readonly zoomWith: ((box: Bounds) => number) | null
}

/** The nodes a newcomer keeps clear of, and what its search has learned of them. */
interface Around {
  readonly survivors: readonly SimNode[]
  /** Everything placed so far, survivors first. */
  readonly placed: SimNode[]
  /** `placed` again, by cell. */
  readonly grid: Grid
  /** The survivors' centroid. */
  readonly middle: Point
  /**
   * By where a search starts and what for: which spiral steps are taken. Nodes only join, so a
   * taken spot stays taken, and a burst of workers under one parent tests each spot once.
   */
  readonly taken: Map<string, boolean[]>
}

/** A clear spot, how large the web fits with it (0: far from the survivors), how far off middle. */
interface ClearSpot {
  readonly spot: Point
  readonly zoom: number
  readonly off: number
}

/**
 * Whether one of `clear` fits as large and is as near the middle. Kept out of `spotBy`'s loop,
 * where V8 would allocate for the closure on every step.
 */
const isBeaten = (clear: readonly ClearSpot[], zoom: number, off: number): boolean =>
  clear.some((c) => c.zoom >= zoom && c.off <= off)

/** The clear spot for `node`, spiralling out from `from` (`placeNewcomers` has the ranking). */
const spotBy = (
  node: SimNode,
  from: Point,
  { survivors, placed, grid, middle, taken }: Around,
  placing: Placing,
): Point => {
  const { dense, zoomWith } = placing
  const slack = dense ? DENSE_PLACE_SLACK : PLACE_SLACK
  const near = isNear(survivors)
  const search = [from.x, from.y, node.depth, node.halfWidth, node.below].join()
  const isTaken = taken.get(search) ?? []
  taken.set(search, isTaken)
  const there = { ...node }
  const isHit = (other: SimNode): boolean => !areClear(there, other, dense)
  // Footprints, and the name of a root that arrives late, reach past a cell's neighbours.
  const byCell = dense && node.depth !== 0
  // Clear spots none of which beats another on both counts; `zoom` is 0 far from the survivors.
  const clear: ClearSpot[] = []
  const bestZoom = zoomWith === null ? 1 : Infinity
  let floor = 0
  let limit = Infinity
  // How near the middle the clear spots get, and how near those no spot can out-zoom do.
  let least = Infinity
  let leastAtBest = Infinity
  for (let step = 0; ; step++) {
    const { x, y, out } = spiralAt(step)
    if (out > limit) break
    // Written on every step: an array with holes is far slower to read.
    if ((isTaken[step] ??= false)) continue
    there.x = from.x + x
    there.y = from.y + y
    const off = fromMiddle(there, middle, placing)
    if (off >= leastAtBest) continue
    const isBeside = near(there)
    if (!isBeside && off >= least) continue
    const zoom = isBeside ? (zoomWith?.(boundsOf([...placed, there])) ?? 1) : 0
    if (zoom < floor || isBeaten(clear, zoom, off)) continue
    if (byCell ? grid.some(there, isHit) : placed.some(isHit)) {
      isTaken[step] = true
      continue
    }
    if (limit === Infinity) limit = out * slack
    floor = Math.max(floor, zoom * (1 - PLACE_FIT_SLACK))
    least = Math.min(least, off)
    if (zoom >= bestZoom) leastAtBest = off
    clear.push({ spot: { x: there.x, y: there.y }, zoom, off })
  }
  return clear.filter((c) => c.zoom >= floor).reduce((best, c) => (c.off < best.off ? c : best))
    .spot
}

const byDepth = (nodes: readonly SimNode[]): SimNode[] =>
  [...nodes].sort((a, b) => a.depth - b.depth)

/**
 * Dense look: parents before children and each one's descendants together, so they take the spots
 * by it before another's do. Agents no root leads to (a lost parent, a loop) follow by depth.
 */
const byFamily = (
  nodes: readonly SimNode[],
  parentOf: ReadonlyMap<number, SimNode | undefined>,
): SimNode[] => {
  const childrenOf = new Map<SimNode | undefined, SimNode[]>()
  for (const node of nodes) {
    const parent = parentOf.get(node.id)
    const siblings = childrenOf.get(parent)
    if (siblings === undefined) childrenOf.set(parent, [node])
    else siblings.push(node)
  }
  const walked = new Set<SimNode>()
  // A stack, not recursion: a chain is as deep as it is long.
  const stack = byDepth(nodes).reverse()
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (walked.has(node)) continue
    walked.add(node)
    stack.push(...[...(childrenOf.get(node) ?? [])].reverse())
  }
  return [...walked]
}

/**
 * Every new node of an island with survivors, of any dense one (all of it, on a first layout), and
 * of a normal one, a call per node (slow past a few hundred; the webs are dense past 24):
 * each takes a clear spot (`areClear`) by its parent (the survivors' centroid with none), parents
 * before children, families together in the dense look (`byFamily`): of those up to PLACE_SLACK
 * (DENSE_PLACE_SLACK) times as far as the nearest, one within 2 x LINK_DISTANCE_PX of the
 * survivors if any is, so a burst of new nodes stays by them; of those, with `zoomWith`, one that
 * fits the web within PLACE_FIT_SLACK of the best; and of those the one closest to the middle.
 * Forces cannot do this: a node starting inside a shell of pinned ones stays on top of them.
 */
const placeNewcomers = (
  nodes: readonly SimNode[],
  parentOf: ReadonlyMap<number, SimNode | undefined>,
  middle: Point,
  placing: Placing,
  taken: Around['taken'] = new Map(),
): void => {
  const survivors = nodes.filter((n) => n.fx !== undefined)
  const placed = [...survivors]
  const around: Around = { survivors, placed, grid: gridOf(placed), middle, taken }
  const ordered = placing.dense ? byFamily(nodes, parentOf) : byDepth(nodes)
  for (const node of ordered.filter((n) => n.fx === undefined)) {
    const parent = parentOf.get(node.id)
    const from = parent !== undefined && placed.includes(parent) ? parent : middle
    const spot = spotBy(node, from, around, placing)
    node.x = spot.x
    node.y = spot.y
    placed.push(node)
    around.grid.add(node)
  }
}

/** Dense look: whether `node` is under `other`'s name or its disc is on `other`'s, noise aside. */
const isCoveredBy = (node: SimNode, other: SimNode): boolean => {
  const inner = { ...node, radius: node.radius - PACK_TOLERANCE_PX }
  return (
    squared(node.x - other.x) + squared(node.y - other.y) < squared(inner.radius + other.radius) ||
    isUnderName(inner, other)
  )
}

/** An island's nodes by cell, so a hit test asks only a spot's neighbours and the roots. */
interface Grid {
  readonly add: (node: SimNode) => void
  readonly remove: (node: SimNode) => void
  /** Whether `test` holds for any node that could be near `at`. */
  readonly some: (at: Point, test: (other: SimNode) => boolean) => boolean
}

/** The key of the hit-test cell a spot is in. */
const cellKey = ({ x, y }: Point): number =>
  Math.floor(x / GRID_CELL_PX) * GRID_ROW + Math.floor(y / GRID_CELL_PX)

const gridOf = (nodes: readonly SimNode[]): Grid => {
  // A root's name reaches past any cell, so roots are always asked.
  const roots: SimNode[] = []
  const cells = new Map<number, SimNode[]>()
  const add = (node: SimNode): void => {
    if (node.depth === 0) {
      roots.push(node)
      return
    }
    const key = cellKey(node)
    cells.set(key, [...(cells.get(key) ?? []), node])
  }
  nodes.forEach(add)
  return {
    add,
    remove: (node) => {
      const key = cellKey(node)
      cells.set(
        key,
        (cells.get(key) as SimNode[]).filter((n) => n !== node),
      )
    },
    some: (at, test) => {
      if (roots.some(test)) return true
      const key = cellKey(at)
      return NEIGHBOUR_KEYS.some((by) => cells.get(key + by)?.some(test) ?? false)
    },
  }
}

/**
 * Spots for `node` along the right and bottom edges of `box`, inside them first, from beside it
 * on; the last two, past each edge, are clear of everything in the box.
 */
function* edgeSpots(node: SimNode, box: Bounds): Generator<Point> {
  const right = rightOf(box)
  const bottom = bottomOf(box)
  const inner = { x: right - node.halfWidth, y: bottom - node.radius - node.below }
  for (let y = node.y; y <= inner.y; y += PLACE_STEP_PX) yield { x: inner.x, y }
  for (let x = node.x; x <= inner.x; x += PLACE_STEP_PX) yield { x, y: inner.y }
  yield { x: right + DENSE_COLLIDE_GAP_PX + node.halfWidth, y: node.y }
  yield { x: node.x, y: bottom + DENSE_COLLIDE_GAP_PX + node.radius }
}

/**
 * Dense look: moves each of an island's survivors that is under the root's name or on another disc,
 * hubs first, to a clear spot. One gets covered when its disc grows (its dispatcher went, so it
 * hangs a step shallower) or the root's name does. It moves only right or down, like every
 * survivor. The nearest clear spot that keeps the island's size wins; an island dense on its own
 * may also grow while it fits the Agents pane at MIN_DENSE_FIT_ZOOM. With no such spot, the one
 * that grows the island least does, its longer side (by `aspect`) first, so islands that share the
 * pane keep their shape and their rows fit. An island larger than UNCOVER_REACH_PX is searched that
 * far, then along its edges (`edgeSpots`).
 */
const uncover = (
  nodes: readonly SimNode[],
  childCount: ReadonlyMap<number, number>,
  aspect: number,
): void => {
  const rank = (n: SimNode): number => (isHub(childCount.get(n.id) as number) ? 0 : 1)
  const movable = nodes.filter((n) => n.depth !== 0).sort((a, b) => rank(a) - rank(b))
  const pane = isDense(nodes.length)
    ? {
        width: DENSE_FIT_VIEW_PX.width / MIN_DENSE_FIT_ZOOM - 2 * FIT_FRAME_PAD_PX,
        height: DENSE_FIT_VIEW_PX.height / MIN_DENSE_FIT_ZOOM - 2 * FIT_FRAME_PAD_PX,
      }
    : { width: 0, height: 0 }
  const grid = gridOf(nodes)
  for (const node of movable) {
    if (!grid.some(node, (other) => other !== node && isCoveredBy(node, other))) continue
    const box = boundsOf(nodes)
    const others = boundsOf(nodes.filter((n) => n !== node))
    const maxWidth = Math.max(box.width, pane.width)
    const maxHeight = Math.max(box.height, pane.height)
    grid.remove(node)
    const there = { ...node }
    let best: Point = node
    let least = Infinity
    const isHit = (other: SimNode): boolean => !areClear(there, other, true)
    /** Takes the spot if it is clear and grows the island less than the best so far. */
    const offer = (x: number, y: number): void => {
      const width =
        Math.max(rightOf(others), x + node.halfWidth) - Math.min(others.x, x - node.halfWidth)
      const height =
        Math.max(bottomOf(others), y + node.radius + node.below) -
        Math.min(others.y, y - node.radius)
      const across = width / aspect
      const growth =
        width <= maxWidth && height <= maxHeight
          ? 0
          : LONG_SIDE_WEIGHT * Math.max(across, height) + across + height
      if (growth >= least) return
      there.x = x
      there.y = y
      if (grid.some(there, isHit)) return
      best = { x, y }
      least = growth
    }
    const reach = Math.sqrt(squared(box.width) + squared(box.height))
    const far = Math.min(reach, UNCOVER_REACH_PX)
    for (let step = 0; least > 0 && spiralAt(step).out <= far; step++) {
      const { x, y } = spiralAt(step)
      if (x < 0 || y < 0) continue
      offer(node.x + x, node.y + y)
    }
    if (reach > UNCOVER_REACH_PX) {
      for (const { x, y } of edgeSpots(node, box)) {
        if (least === 0) break
        offer(x, y)
      }
    }
    node.x = best.x
    node.y = best.y
    grid.add(node)
  }
}

/** One island's nodes before it settles; survivors in `previous` are pinned at their old point. */
const nodesOf = (
  island: Island,
  counts: ReadonlyMap<number, number>,
  dense: boolean,
  previous: ReadonlyMap<string, Point> | undefined,
  tag: string,
): SimNode[] =>
  island.agents.map((agent, i) => {
    const key = nodeKey(island.sessionId, agent.id)
    const spiral = SPIRAL_STEP_PX * Math.sqrt(i)
    const radius = nodeSizePx(agent.depth, dense) / 2
    const node: SimNode = {
      id: agent.id,
      depth: agent.depth,
      key,
      radius,
      ...labelRoom(agent, radius, dense, counts.get(agent.id) as number, tag),
      x: spiral * detCos(i * GOLDEN_ANGLE),
      y: spiral * detSin(i * GOLDEN_ANGLE),
    }
    const old = previous?.get(key)
    if (old) {
      node.x = old.x
      node.y = old.y
      node.fx = old.x
      node.fy = old.y
    }
    return node
  })

/** The mean of some nodes' centres; (0, 0) with none. */
const centroidOf = (nodes: readonly SimNode[]): Point => ({
  x: nodes.reduce((sum, n) => sum + n.x, 0) / Math.max(nodes.length, 1),
  y: nodes.reduce((sum, n) => sum + n.y, 0) / Math.max(nodes.length, 1),
})

/**
 * Settle one island's `nodes` where they are to be drawn; survivors stay pinned. A new island in the
 * normal look is placed as if its agents had come one at a time, so it takes the shape `placing`
 * asks for as a grown one does, or is `simulated`, which grows it round. Dense ones never simulate:
 * ticking hundreds of agents stalls the window, and packs them looser.
 */
const settle = (
  island: Island,
  nodes: SimNode[],
  counts: ReadonlyMap<number, number>,
  placing: Placing,
  simulated: boolean,
): void => {
  const { dense, aspect } = placing
  const pinned = nodes.filter((n) => n.fx !== undefined)
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const parentOf = new Map(island.edges.map((e) => [e.child, byId.get(e.parent)]))

  if (dense || pinned.length > 0) {
    if (dense) uncover(pinned, counts, aspect)
    placeNewcomers(nodes, parentOf, centroidOf(pinned), placing)
    return
  }
  if (!simulated) {
    const placed: SimNode[] = []
    // Every call adds one node, so what one finds taken stays taken for the next.
    const taken: Around['taken'] = new Map()
    for (const node of byDepth(nodes)) {
      // The first goes where the row puts a lone agent, so the rest find the spots growth would.
      const middle = placed.length === 0 ? { x: node.halfWidth, y: 0 } : centroidOf(placed)
      placeNewcomers([...placed, node], parentOf, middle, placing, taken)
      // Marks it a survivor for the next call, which reads only `fx`.
      node.fx = node.x
      placed.push(node)
    }
    return
  }

  const links: SimulationLinkDatum<SimNode>[] = island.edges
    .filter((e) => byId.has(e.parent) && byId.has(e.child))
    .map((e) => ({ source: e.parent, target: e.child }))
  // d3-force's own random source is seeded, so the same agents always settle the same way.
  const simulation = forceSimulation<SimNode>(nodes)
  simulation
    .alphaDecay(ALPHA_DECAY)
    .force(
      'link',
      forceLink<SimNode, SimulationLinkDatum<SimNode>>(links)
        .id((n) => n.id)
        .distance(LINK_DISTANCE_PX),
    )
    .force('charge', forceManyBody<SimNode>().strength(CHARGE_STRENGTH))
    .force(
      'collide',
      forceCollide<SimNode>((n) => n.radius + COLLIDE_GAP_PX / 2).iterations(COLLIDE_ITERATIONS),
    )
    .force('footprint', footprintForce(nodes))
    .stop()
    .tick(SETTLE_TICKS)
}

/** Translate a whole island so its bounds start at `x`; inner offsets are unchanged. */
const moveTo = (layout: IslandLayout, x: number): IslandLayout => {
  const dx = x - layout.bounds.x
  return {
    sessionId: layout.sessionId,
    positions: new Map([...layout.positions].map(([k, p]) => [k, { x: p.x + dx, y: p.y }])),
    bounds: { ...layout.bounds, x },
  }
}

/** Translate a whole island by (dx, dy); inner offsets are unchanged. */
const moveBy = (layout: IslandLayout, dx: number, dy: number): IslandLayout => ({
  sessionId: layout.sessionId,
  positions: new Map([...layout.positions].map(([k, p]) => [k, { x: p.x + dx, y: p.y + dy }])),
  bounds: { ...layout.bounds, x: layout.bounds.x + dx, y: layout.bounds.y + dy },
})

const rightOf = (bounds: Bounds): number => bounds.x + bounds.width
const bottomOf = (bounds: Bounds): number => bounds.y + bounds.height

interface Entry {
  layout: IslandLayout
  /** Where the island's survivors sit; null for an all-new island. */
  readonly anchor: Point | null
}

/**
 * Normal look: islands with survivors keep their place unless a left neighbour grew into them:
 * walking left to right, each is pushed right just enough to keep the gap. Nothing is pulled
 * left, so a shrink or an unchanged refetch moves nothing. All-new islands go side by side to the
 * right of everything placed.
 */
const packRow = (entries: readonly Entry[]): IslandLayout[] => {
  const kept = entries
    .flatMap((entry) => (entry.anchor === null ? [] : [{ entry, anchor: entry.anchor.x }]))
    .sort((a, b) => a.anchor - b.anchor)
  let cursor = 0
  let minX = -Infinity
  for (const { entry } of kept) {
    if (entry.layout.bounds.x < minX - PACK_TOLERANCE_PX) entry.layout = moveTo(entry.layout, minX)
    minX = rightOf(entry.layout.bounds) + ISLAND_GAP_PX
    cursor = Math.max(cursor, minX)
  }
  return entries.map((entry) => {
    if (entry.anchor !== null) return entry.layout
    const placed = moveTo(entry.layout, cursor)
    cursor += placed.bounds.width + ISLAND_GAP_PX
    return placed
  })
}

/**
 * Dense look: the Edge's Agents pane (1130x534) less a whole-web fit's padding (AgentWeb's
 * FIT_FRAME_PADDING: 51 each side, 127 above for Re-fit, 24 below), screen px. Rows are sized
 * to fill it.
 */
export const DENSE_FIT_VIEW_PX = { width: 1028, height: 383 } as const
/** A fit frames each island's cluster target: its bounds padded this much (CLUSTER_PAD_PX). */
export const FIT_FRAME_PAD_PX = 48

/** The zoom a fit of a web this size lands on in the Agents pane, before React Flow clamps it. */
const fitZoom = (width: number, height: number): number =>
  Math.min(
    DENSE_FIT_VIEW_PX.width / (width + 2 * FIT_FRAME_PAD_PX),
    DENSE_FIT_VIEW_PX.height / (height + 2 * FIT_FRAME_PAD_PX),
  )

/**
 * The zoom a whole-web fit of `layouts` lands on in the Agents pane, before React Flow clamps it.
 * No layouts frame nothing, so nothing limits the zoom: `Infinity` (never the `-0` the maths gives).
 */
export const denseFitZoom = (layouts: readonly IslandLayout[]): number => {
  if (layouts.length === 0) return Infinity
  const boxes = layouts.map((l) => l.bounds)
  const width = Math.max(...boxes.map(rightOf)) - Math.min(...boxes.map((b) => b.x))
  const height = Math.max(...boxes.map(bottomOf)) - Math.min(...boxes.map((b) => b.y))
  return fitZoom(width, height)
}

/** Whether two islands come closer than DENSE_ISLAND_GAP_PX on both axes. */
const clashes = (a: Bounds, b: Bounds): boolean =>
  a.x < rightOf(b) + DENSE_ISLAND_GAP_PX - PACK_TOLERANCE_PX &&
  b.x < rightOf(a) + DENSE_ISLAND_GAP_PX - PACK_TOLERANCE_PX &&
  a.y < bottomOf(b) + DENSE_ISLAND_GAP_PX - PACK_TOLERANCE_PX &&
  b.y < bottomOf(a) + DENSE_ISLAND_GAP_PX - PACK_TOLERANCE_PX

/**
 * Dense look: islands with survivors keep their place unless a grown island now crowds them.
 * Walking them left to right, each moves right or down, whichever is shorter, just far enough to
 * keep the gap to every island already walked. Nothing moves left or up, so a shrink, a departure
 * or an unchanged refetch moves nothing.
 */
const keepSurvivors = (entries: readonly Entry[]): IslandLayout[] => {
  const kept = entries
    .flatMap((entry) => (entry.anchor === null ? [] : [{ entry, anchor: entry.anchor }]))
    .sort((a, b) => a.anchor.x - b.anchor.x || a.anchor.y - b.anchor.y)
  const placed: IslandLayout[] = []
  for (const { entry } of kept) {
    let layout = entry.layout
    // Each walked island is cleared at most once: a move never comes back left or up.
    for (
      let hit = placed.find((p) => clashes(layout.bounds, p.bounds));
      hit !== undefined;
      hit = placed.find((p) => clashes(layout.bounds, p.bounds))
    ) {
      const dx = rightOf(hit.bounds) + DENSE_ISLAND_GAP_PX - layout.bounds.x
      const dy = bottomOf(hit.bounds) + DENSE_ISLAND_GAP_PX - layout.bounds.y
      layout = dx <= dy ? moveBy(layout, dx, 0) : moveBy(layout, 0, dy)
    }
    entry.layout = layout
    placed.push(layout)
  }
  return placed
}

/**
 * Where a new island of `size` goes among `boxes`: the first spot in reading order right of a
 * placed island, top-aligned with it, that keeps the gap to every island and ends within `limit`
 * of the web's left edge; else a new row under everything.
 */
const spotFor = (boxes: readonly Bounds[], size: Bounds, limit: number): Point => {
  if (boxes.length === 0) return { x: 0, y: 0 }
  const left = Math.min(...boxes.map((b) => b.x))
  const fits = (p: Point): boolean =>
    p.x + size.width <= left + limit + PACK_TOLERANCE_PX &&
    !boxes.some((b) => clashes({ ...size, ...p }, b))
  const beside = boxes
    .map((b) => ({ x: rightOf(b) + DENSE_ISLAND_GAP_PX, y: b.y }))
    .filter(fits)
    .sort((a, b) => a.y - b.y || a.x - b.x)
  return beside[0] ?? { x: left, y: Math.max(...boxes.map(bottomOf)) + DENSE_ISLAND_GAP_PX }
}

/** Place the all-new islands, in order, around the `kept` ones; rows end at `limit`. */
const placeNew = (
  kept: readonly IslandLayout[],
  fresh: readonly IslandLayout[],
  limit: number,
): IslandLayout[] => {
  const boxes = kept.map((l) => l.bounds)
  return fresh.map((layout) => {
    const spot = spotFor(boxes, layout.bounds, limit)
    const placed = moveBy(layout, spot.x - layout.bounds.x, spot.y - layout.bounds.y)
    boxes.push(placed.bounds)
    return placed
  })
}

/**
 * The row widths worth trying for `widths` in order, widest first: for each k, the widest run of
 * k neighbours a gap apart, so every row holds at least k islands.
 */
const rowLimits = (widths: readonly number[]): number[] =>
  widths.map((_, i) => {
    const k = widths.length - i
    let widest = 0
    for (let start = 0; start + k <= widths.length; start++) {
      const run = widths.slice(start, start + k).reduce((sum, w) => sum + w, 0)
      widest = Math.max(widest, run + (k - 1) * DENSE_ISLAND_GAP_PX)
    }
    return widest
  })

/**
 * Dense look: survivors keep their places (`keepSurvivors`) and new islands fill rows around
 * them. One row while it fits the Agents pane at or above MIN_DENSE_FIT_ZOOM; past that, the row
 * width that fits the whole web at the largest zoom (the fewest rows on a tie).
 */
const packRows = (entries: readonly Entry[]): IslandLayout[] => {
  const kept = keepSurvivors(entries)
  const fresh = entries.flatMap((e) => (e.anchor === null ? [e.layout] : []))
  let best = placeNew(kept, fresh, Infinity)
  const zoomOf = (placed: readonly IslandLayout[]): number => denseFitZoom([...kept, ...placed])
  if (fresh.length > 0 && zoomOf(best) < MIN_DENSE_FIT_ZOOM) {
    let bestZoom = zoomOf(best)
    for (const limit of rowLimits(entries.map((e) => e.layout.bounds.width))) {
      const placed = placeNew(kept, fresh, limit)
      const zoom = zoomOf(placed)
      if (zoom > bestZoom) [best, bestZoom] = [placed, zoom]
    }
  }
  let next = 0
  return entries.map((e) => (e.anchor === null ? (best[next++] as IslandLayout) : e.layout))
}

/**
 * The whole web, each island grown `aspect` times as wide as tall. Normal look: a new island is
 * placed so, or `simulated`; one with survivors that shares the row grows by how the row fits.
 */
const layAt = (
  islands: readonly Island[],
  { previous, dense = false, tag = NEEDS_YOU_TAG }: LayoutOptions,
  aspect: number,
  simulated = false,
): IslandLayout[] => {
  const webs = islands.map((island) => {
    const counts = childCounts(island)
    const nodes = nodesOf(island, counts, dense, previous, tag)
    const pinned = nodes.filter((n) => n.fx !== undefined)
    // Where the island's survivors sit orders the walk; growth can't reorder it.
    return { island, counts, nodes, anchor: pinned.length > 0 ? boundsOf(pinned) : null }
  })
  const entries: Entry[] = webs.map((web) => {
    const { island, counts, nodes, anchor } = web
    const others = webs.flatMap((w) => (w === web || w.anchor === null ? [] : [w.anchor]))
    // Normal sessions share one row, so there each spot counts by how the whole row fits.
    const growsInRow = !dense && islands.length > 1 && anchor !== null
    const placing: Placing = growsInRow
      ? { dense, aspect: 1, zoomWith: (box) => rowFitZoom(box, others) }
      : { dense, aspect, zoomWith: null }
    settle(island, nodes, counts, placing, simulated)
    const layout: IslandLayout = {
      sessionId: island.sessionId,
      positions: positionsOf(nodes),
      bounds: boundsOf(nodes),
    }
    return { layout, anchor }
  })
  return dense ? packRows(entries) : packRow(entries)
}

export const layoutWeb = (
  islands: readonly Island[],
  options: LayoutOptions = {},
): IslandLayout[] => {
  const { previous, dense = false } = options
  // An island alone takes the pane's shape. Those that share it take whichever shape fits larger.
  if (islands.length === 1) return layAt(islands, options, paneAspect())
  let best: IslandLayout[] = dense ? [] : layAt(islands, options, 1, true)
  let bestZoom = dense ? 0 : denseFitZoom(best)
  const isNew = ({ sessionId, agents }: Island): boolean =>
    !agents.some((a) => previous?.has(nodeKey(sessionId, a.id)))
  // In the normal look only a new island has a shape to choose.
  const rowAspects = islands.some(isNew) ? ROW_ASPECTS : []
  for (const aspect of dense ? SHARED_ASPECTS : rowAspects) {
    const layouts = layAt(islands, options, aspect)
    const zoom = denseFitZoom(layouts)
    if (zoom > bestZoom) [best, bestZoom] = [layouts, zoom]
  }
  return best
}
