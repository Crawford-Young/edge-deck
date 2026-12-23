// edge-deck#3: finished workers stay in the web, so a long session's island only grows, mostly
// one worker at a time around survivors that keep their places.
import { describe, expect, it } from 'vitest'
import type { GraphAgent, Island } from '../types'
import {
  DENSE_COLLIDE_GAP_PX,
  LABEL_BELOW_PX,
  LABEL_SIDE_PX,
  denseFitZoom,
  layoutWeb,
  type IslandLayout,
  type Point,
} from './layout'
import {
  DENSE_NODE_COUNT,
  HALO_SCREEN_PX,
  MIN_DENSE_FIT_ZOOM,
  isDense,
  nodeKey,
  nodeSizePx,
} from './rules'

type Shape = 'star' | 'nested'

/** One session of n agents: all under the root, or two of every three under a depth-1 worker. */
const session = (n: number, shape: Shape): Island => {
  const agents: GraphAgent[] = Array.from({ length: n }, (_, i) => {
    const id = i + 1
    const nested = shape === 'nested' && id > 3 && id % 3 !== 0
    const parent = id === 1 ? null : nested ? id - (id % 3) : 1
    return {
      id,
      parent,
      kind: id === 1 ? 'orchestrator' : 'subagent',
      role: 'worker',
      chargeKey: null,
      name: null,
      state: id === 1 ? 'working' : 'done',
      costUsd: null,
      contextPct: null,
      depth: parent === null ? 0 : nested ? 2 : 1,
      focus: null,
    }
  })
  return {
    sessionId: 's-1',
    startedAtMs: null,
    sessionCostUsd: null,
    agents,
    edges: agents.flatMap((a) =>
      a.parent === null ? [] : [{ parent: a.parent, child: a.id, kind: 'dispatch' }],
    ),
  }
}

const only = (layouts: readonly IslandLayout[]): IslandLayout => {
  const [layout] = layouts
  if (!layout) throw new Error('no layout')
  return layout
}

/** Lays the session out at every size from 1 to n, as the web does: a flip starts afresh. */
const grow = (n: number, shape: Shape): IslandLayout => {
  let layout: IslandLayout | null = null
  for (let size = 1; size <= n; size++) {
    const previous =
      layout === null || size === DENSE_NODE_COUNT + 1 ? new Map<string, Point>() : layout.positions
    layout = only(layoutWeb([session(size, shape)], { dense: isDense(size), previous }))
    for (const [key, point] of previous) expect(layout.positions.get(key)).toEqual(point)
  }
  return layout as IslandLayout
}

const placed = (n: number, shape: Shape, layout: IslandLayout) =>
  session(n, shape).agents.map((a) => {
    const at = layout.positions.get(nodeKey('s-1', a.id))
    if (!at) throw new Error(`agent ${a.id} not placed`)
    return { ...at, radius: nodeSizePx(a.depth, isDense(n)) / 2 }
  })

const pairs = <T>(all: readonly T[]): [T, T][] =>
  all.flatMap((a, i) => all.slice(i + 1).map((b): [T, T] => [a, b]))

describe.each(['star', 'nested'] as const)(
  'a %s session that grows one worker at a time',
  (shape) => {
    it.each([60, 120])('keeps %i dense discs clear of each other, halo included', (n) => {
      const gaps = pairs(placed(n, shape, grow(n, shape))).map(
        ([a, b]) => Math.hypot(a.x - b.x, a.y - b.y) - a.radius - b.radius,
      )
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(DENSE_COLLIDE_GAP_PX - HALO_SCREEN_PX)
    })

    it('still fits 60 agents at or above MIN_DENSE_FIT_ZOOM', () => {
      expect(denseFitZoom([grow(60, shape)])).toBeGreaterThanOrEqual(MIN_DENSE_FIT_ZOOM)
    })

    it('keeps every disc and label block apart in the normal look', () => {
      const nodes = placed(DENSE_NODE_COUNT, shape, grow(DENSE_NODE_COUNT, shape))
      for (const [a, b] of pairs(nodes)) {
        const besides = Math.abs(a.x - b.x) >= a.radius + b.radius + 2 * LABEL_SIDE_PX
        const upper = a.y - a.radius <= b.y - b.radius ? a : b
        const lower = upper === a ? b : a
        const below = lower.y - lower.radius >= upper.y + upper.radius + LABEL_BELOW_PX
        expect(besides || below).toBe(true)
      }
    })
  },
)

it('puts a dense newcomer with no parent among the survivors, clear of them', () => {
  const before = only(layoutWeb([session(30, 'star')], { dense: true }))
  const next = session(31, 'star')
  const orphaned = { ...next, edges: next.edges.filter((e) => e.child !== 31) }
  const after = only(layoutWeb([orphaned], { dense: true, previous: before.positions }))
  const at = after.positions.get(nodeKey('s-1', 31)) as Point
  const others = placed(30, 'star', after)
  const radius = nodeSizePx(1, true) / 2
  const gaps = others.map((o) => Math.hypot(at.x - o.x, at.y - o.y) - o.radius - radius)
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(DENSE_COLLIDE_GAP_PX - HALO_SCREEN_PX)
  // Beside the web, not off at the world's origin or beyond it.
  expect(Math.min(...gaps)).toBeLessThan(nodeSizePx(0, true))
})
