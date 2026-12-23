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
/** Extra clearance around each node's disc in the collide force, px. */
export const COLLIDE_GAP_PX = haloReachPx(NORMAL_HALO_ZOOM) + HALO_SCREEN_PX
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
/** Offset of a new node from its seed (surviving parent or survivors' centroid), px. */
export const SEED_OFFSET_PX = LINK_DISTANCE_PX / 2
/** Seeded generator constants (LCG, Numerical Recipes). */
/** How finely a dense newcomer's search for a clear spot spirals out, flow px. */
const PLACE_STEP_PX = 8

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
  /** The line a named node draws under its name when it waits; NEEDS_YOU_TAG by default. */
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

/**
 * Dense look, survivors kept: each new node takes the clear spot nearest its parent (the
 * survivors' centroid with none), spiralling outward, parents before children. Forces cannot do
 * this: a node starting inside a shell of pinned ones stays on top of them.
 */
const placeNewcomers = (
  nodes: readonly SimNode[],
  parentOf: ReadonlyMap<number, SimNode | undefined>,
  depthOf: ReadonlyMap<number, number>,
  centroid: Point,
): void => {
  const placed = nodes.filter((n) => n.fx !== undefined)
  const newcomers = nodes
    .filter((n) => n.fx === undefined)
    .sort((a, b) => (depthOf.get(a.id) as number) - (depthOf.get(b.id) as number))
  for (const node of newcomers) {
    const parent = parentOf.get(node.id)
    const anchor = parent !== undefined && placed.includes(parent) ? parent : centroid
    const { x, y } = anchor
    const isClear = () =>
      placed.every(
        (other) =>
          (node.x - other.x) ** 2 + (node.y - other.y) ** 2 >=
          (node.radius + other.radius + DENSE_COLLIDE_GAP_PX) ** 2,
      )
    let step = 0
    do {
      const reach = PLACE_STEP_PX * Math.sqrt(step)
      node.x = x + reach * detCos(step * GOLDEN_ANGLE)
      node.y = y + reach * detSin(step * GOLDEN_ANGLE)
      step += 1
    } while (!isClear())
    placed.push(node)
  }
}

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
    if (dense) {
      placeNewcomers(nodes, parentOf, new Map(island.agents.map((a) => [a.id, a.depth])), centroid)
      return { nodes, positions: positionsOf(nodes), survivors }
    }
    let seeded = 0
    for (const node of nodes) {
      if (node.fx !== undefined) continue
      const parent = parentOf.get(node.id)
      const anchor = parent?.fx === undefined ? centroid : parent
      const angle = seeded * GOLDEN_ANGLE
      node.x = anchor.x + SEED_OFFSET_PX * detCos(angle)
      node.y = anchor.y + SEED_OFFSET_PX * detSin(angle)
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
      .alphaDecay(ALPHA_DECAY)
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

  return { nodes, positions: positionsOf(nodes), survivors }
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

/**
 * The zoom a whole-web fit of `layouts` lands on in the Agents pane, before React Flow clamps it.
 * No layouts frame nothing, so nothing limits the zoom: `Infinity` (never the `-0` the maths gives).
 */
export const denseFitZoom = (layouts: readonly IslandLayout[]): number => {
  if (layouts.length === 0) return Infinity
  const boxes = layouts.map((l) => l.bounds)
  const width = Math.max(...boxes.map(rightOf)) - Math.min(...boxes.map((b) => b.x))
  const height = Math.max(...boxes.map(bottomOf)) - Math.min(...boxes.map((b) => b.y))
  return Math.min(
    DENSE_FIT_VIEW_PX.width / (width + 2 * FIT_FRAME_PAD_PX),
    DENSE_FIT_VIEW_PX.height / (height + 2 * FIT_FRAME_PAD_PX),
  )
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

export const layoutWeb = (
  islands: readonly Island[],
  options: LayoutOptions = {},
): IslandLayout[] => {
  const { previous, dense = false, tag = NEEDS_YOU_TAG } = options
  const entries: Entry[] = islands.map((island) => {
    const { nodes, positions, survivors } = settle(island, dense, previous, tag)
    const layout: IslandLayout = {
      sessionId: island.sessionId,
      positions,
      bounds: boundsOf(nodes),
    }
    // Where the island's survivors sit orders the walk; growth can't reorder it.
    const pinned = survivors > 0 ? boundsOf(nodes.filter((n) => n.fx !== undefined)) : null
    return { layout, anchor: pinned && { x: pinned.x, y: pinned.y } }
  })
  return dense ? packRows(entries) : packRow(entries)
}
