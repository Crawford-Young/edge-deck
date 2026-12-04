import { forceCollide, forceLink, forceManyBody, forceSimulation } from 'd3-force'
import type { SimulationLinkDatum, SimulationNodeDatum } from 'd3-force'
import type { GraphAgent, Island } from '../types'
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
  isRootOrHub,
  nodeKey,
  nodeSizePx,
  type DenseLabelRoom,
} from './rules'

/** Synchronous simulation ticks per island. */
export const SETTLE_TICKS = 300
/** Minimum horizontal space between two islands' bounds, px. */
export const ISLAND_GAP_PX = 160
/**
 * Dense look: minimum horizontal space between two islands' bounds, px. Islands sit in one row,
 * so a many-island web is as wide as its gaps let it be; this still keeps the two cluster targets'
 * 48px pads (`CLUSTER_PAD_PX`) 16px apart.
 */
export const DENSE_ISLAND_GAP_PX = 112
/**
 * Normal look: how far a node's label block (role, charge, state, cost) hangs below its disc,
 * flow px. Measured live: the ring button is about 230 x 223 around a 120 px root disc.
 */
export const LABEL_BELOW_PX = 103
/** Normal look: how far a node's label block reaches past each side of its disc, flow px. */
export const LABEL_SIDE_PX = 55
/** Extra clearance around each node's disc in the collide force, px. */
export const COLLIDE_GAP_PX = 24
/**
 * Dense look: extra clearance around each disc in the collide force, px. The layout runs once,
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
/** Dense look: link length, px; shorter than the collide discs so links pull tight. */
export const DENSE_LINK_DISTANCE_PX = 32
/** Dense look: many-body repulsion strength; weak so a big web stays compact. */
export const DENSE_CHARGE_STRENGTH = -20
/** Collide force iterations per tick. */
export const COLLIDE_ITERATIONS = 4
/** Footprint force passes per tick. */
export const FOOTPRINT_ITERATIONS = 2
/** Spiral spacing of the deterministic start positions, px. */
export const SPIRAL_STEP_PX = 60
/** Golden angle, radians; spreads start positions evenly. */
export const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))
/** Offset of a new node from its seed (surviving parent or survivors' centroid), px. */
export const SEED_OFFSET_PX = LINK_DISTANCE_PX / 2
/** Seeded generator constants (LCG, Numerical Recipes). */
const LCG_MULTIPLIER = 1664525
const LCG_INCREMENT = 1013904223
const LCG_MODULUS = 2 ** 32
const RANDOM_SEED = 1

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
  /** The line a named node that needs you draws under its name; NEEDS_YOU_TAG by default. */
  tag?: string
}

interface SimNode extends SimulationNodeDatum {
  id: number
  radius: number
  /** How far the node's label reaches below its disc, flow px. */
  below: number
  /** How far the node's disc or label reaches either side of its centre, flow px. */
  halfWidth: number
  key: string
  x: number
  y: number
}

const seededRandom = (): (() => number) => {
  let state = RANDOM_SEED
  return () => {
    state = (LCG_MULTIPLIER * state + LCG_INCREMENT) % LCG_MODULUS
    return state / LCG_MODULUS
  }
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
 * Normal look: a force that keeps every pair of nodes' footprints (disc plus label block, padded
 * by half COLLIDE_GAP_PX) from intersecting. It pushes along the axis of smaller overlap, and a
 * pinned node never moves.
 */
const footprintForce = (nodes: readonly SimNode[]): (() => void) => {
  const pad = COLLIDE_GAP_PX / 2
  const halfW = (n: SimNode) => n.radius + LABEL_SIDE_PX + pad
  const halfH = (n: SimNode) => n.radius + LABEL_BELOW_PX / 2 + pad
  const centreY = (n: SimNode) => n.y + LABEL_BELOW_PX / 2
  return () => {
    for (let i = 0; i < FOOTPRINT_ITERATIONS; i++) {
      nodes.forEach((a, ai) => {
        for (const b of nodes.slice(ai + 1)) {
          const dx = b.x - a.x
          const dy = centreY(b) - centreY(a)
          const ox = halfW(a) + halfW(b) - Math.abs(dx)
          const oy = halfH(a) + halfH(b) - Math.abs(dy)
          if (ox <= 0 || oy <= 0) continue
          const wa = a.fx === undefined ? 1 : 0
          const wb = b.fx === undefined ? 1 : 0
          if (wa + wb === 0) continue
          const alongX = ox < oy
          const shift = (alongX ? ox : oy) / (wa + wb)
          const sign = (alongX ? dx : dy) >= 0 ? 1 : -1
          if (alongX) {
            a.x -= sign * shift * wa
            b.x += sign * shift * wb
          } else {
            a.y -= sign * shift * wa
            b.y += sign * shift * wb
          }
        }
      })
    }
  }
}

/** A dense root's or hub's label room for `agent`; null for a node the dense look never names. */
const denseRoomOf = (agent: GraphAgent, childCount: number, tag: string): DenseLabelRoom | null =>
  isRootOrHub(agent.depth, childCount)
    ? denseLabelRoom(agentLabel(agent), agent.depth, agent.state === 'needs_you' ? tag : null)
    : null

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
 * the dense look, each root's and hub's label room (its name, and whether it needs you). A
 * leaf's name or state, a cost, or any other state never re-lays out.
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

/** Settle one island; survivors in `previous` are pinned at their old point. */
const settle = (
  island: Island,
  dense: boolean,
  previous: ReadonlyMap<string, Point> | undefined,
  tag: string,
): { nodes: SimNode[]; positions: Map<string, Point>; survivors: number } => {
  const counts = childCounts(island)
  const nodes: SimNode[] = island.agents.map((agent, i) => {
    const key = nodeKey(island.sessionId, agent.id)
    const spiral = SPIRAL_STEP_PX * Math.sqrt(i)
    const radius = nodeSizePx(agent.depth, dense) / 2
    const node: SimNode = {
      id: agent.id,
      key,
      radius,
      ...labelRoom(agent, radius, dense, counts.get(agent.id) as number, tag),
      x: spiral * Math.cos(i * GOLDEN_ANGLE),
      y: spiral * Math.sin(i * GOLDEN_ANGLE),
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
  const pinned = nodes.filter((n) => n.fx !== undefined)
  const survivors = pinned.length
  const byId = new Map(nodes.map((n) => [n.id, n]))

  // New nodes in an island with survivors start beside their surviving parent,
  // else beside the survivors' centroid, never near world (0,0).
  if (survivors > 0) {
    const parentOf = new Map(island.edges.map((e) => [e.child, byId.get(e.parent)]))
    const centroid = {
      x: pinned.reduce((sum, n) => sum + n.x, 0) / survivors,
      y: pinned.reduce((sum, n) => sum + n.y, 0) / survivors,
    }
    let seeded = 0
    for (const node of nodes) {
      if (node.fx !== undefined) continue
      const parent = parentOf.get(node.id)
      const anchor = parent?.fx === undefined ? centroid : parent
      const angle = seeded * GOLDEN_ANGLE
      node.x = anchor.x + SEED_OFFSET_PX * Math.cos(angle)
      node.y = anchor.y + SEED_OFFSET_PX * Math.sin(angle)
      seeded += 1
    }
  }

  // Nothing can move when every node is pinned.
  if (survivors < nodes.length) {
    const links: SimulationLinkDatum<SimNode>[] = island.edges
      .filter((e) => byId.has(e.parent) && byId.has(e.child))
      .map((e) => ({ source: e.parent, target: e.child }))
    const simulation = forceSimulation<SimNode>(nodes)
    simulation
      .randomSource(seededRandom())
      .force(
        'link',
        forceLink<SimNode, SimulationLinkDatum<SimNode>>(links)
          .id((n) => n.id)
          .distance(dense ? DENSE_LINK_DISTANCE_PX : LINK_DISTANCE_PX),
      )
      .force(
        'charge',
        forceManyBody<SimNode>().strength(dense ? DENSE_CHARGE_STRENGTH : CHARGE_STRENGTH),
      )
      .force(
        'collide',
        forceCollide<SimNode>(
          (n) => n.radius + (dense ? DENSE_COLLIDE_GAP_PX : COLLIDE_GAP_PX) / 2,
        ).iterations(COLLIDE_ITERATIONS),
      )
      .stop()
    if (!dense) simulation.force('footprint', footprintForce(nodes))
    simulation.tick(SETTLE_TICKS)
  }

  const positions = new Map<string, Point>()
  for (const n of nodes) positions.set(n.key, { x: n.x, y: n.y })
  return { nodes, positions, survivors }
}

/** A gap short of the look's island gap by no more than this is float noise, not overlap, px. */
const PACK_TOLERANCE_PX = 1e-6

/** Translate a whole island so its bounds start at `x`; inner offsets are unchanged. */
const moveTo = (layout: IslandLayout, x: number): IslandLayout => {
  const dx = x - layout.bounds.x
  return {
    sessionId: layout.sessionId,
    positions: new Map([...layout.positions].map(([k, p]) => [k, { x: p.x + dx, y: p.y }])),
    bounds: { ...layout.bounds, x },
  }
}

const rightOf = (layout: IslandLayout): number => layout.bounds.x + layout.bounds.width

export const layoutWeb = (
  islands: readonly Island[],
  options: LayoutOptions = {},
): IslandLayout[] => {
  const { previous, dense = false, tag = NEEDS_YOU_TAG } = options
  const gap = dense ? DENSE_ISLAND_GAP_PX : ISLAND_GAP_PX
  const entries = islands.map((island) => {
    const { nodes, positions, survivors } = settle(island, dense, previous, tag)
    const layout: IslandLayout = {
      sessionId: island.sessionId,
      positions,
      bounds: boundsOf(nodes),
    }
    // Where the island's survivors sit orders the walk below; growth can't reorder it.
    const anchor = survivors > 0 ? boundsOf(nodes.filter((n) => n.fx !== undefined)).x : null
    return { layout, anchor }
  })

  // Islands with survivors keep their place unless a left neighbour grew into
  // them: walking left to right, each is pushed right just enough to keep
  // the look's gap. Nothing is pulled left, so a shrink or an unchanged refetch
  // moves nothing.
  const kept = entries
    .flatMap((entry) => (entry.anchor === null ? [] : [{ entry, anchor: entry.anchor }]))
    .sort((a, b) => a.anchor - b.anchor)
  let cursor = 0
  let minX = -Infinity
  for (const { entry } of kept) {
    if (entry.layout.bounds.x < minX - PACK_TOLERANCE_PX) entry.layout = moveTo(entry.layout, minX)
    minX = rightOf(entry.layout) + gap
    cursor = Math.max(cursor, minX)
  }

  // All-new islands go side by side to the right of everything placed.
  return entries.map((entry) => {
    if (entry.anchor !== null) return entry.layout
    const placed = moveTo(entry.layout, cursor)
    cursor += placed.bounds.width + gap
    return placed
  })
}
