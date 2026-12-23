// edge-deck#166: a session alone in the pane whose agents all arrive at once (a mount) takes the
// pane's shape, as one that grows an agent at a time does. The Agents pane is far wider than tall,
// so a round web of a few agents draws them under MIN_TAP_PX, where a tap only zooms.
import { describe, expect, it, vi } from 'vitest'
import type { GraphAgent, Island } from '../types'
import {
  LABEL_BELOW_PX,
  LABEL_SIDE_PX,
  denseFitZoom,
  layoutWeb,
  type IslandLayout,
  type Point,
} from './layout'
import { DENSE_NODE_COUNT, MIN_TAP_PX, nodeKey, nodeSizePx } from './rules'

/** Agent id -> parent id, for one session's tree. */
type ParentOf = (id: number) => number | null

const chain: ParentOf = (id) => (id === 1 ? null : id - 1)
const fan: ParentOf = (id) => (id === 1 ? null : 1)
/** The director's planners, each of which dispatches the next four agents. */
const planners: ParentOf = (id) => {
  if (id === 1) return null
  const nth = (id - 2) % 5
  return nth === 0 ? 1 : id - nth
}
const binary: ParentOf = (id) => (id === 1 ? null : Math.floor(id / 2))

const SHAPES: [string, ParentOf][] = [
  ['chain', chain],
  ['fan', fan],
  ['planner tree', planners],
  ['binary tree', binary],
]

const session = (n: number, parentOf: ParentOf): Island => {
  const depths = new Map<number, number>()
  const agents = Array.from({ length: n }, (_, i): GraphAgent => {
    const id = i + 1
    const parent = parentOf(id)
    const depth = parent === null ? 0 : (depths.get(parent) as number) + 1
    depths.set(id, depth)
    return {
      id,
      parent,
      kind: parent === null ? 'orchestrator' : 'subagent',
      role: 'worker',
      chargeKey: null,
      name: null,
      state: 'working',
      costUsd: null,
      contextPct: null,
      depth,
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

const mounted = (n: number, parentOf: ParentOf): IslandLayout =>
  only(layoutWeb([session(n, parentOf)]))

const grown = (n: number, parentOf: ParentOf): IslandLayout => {
  let layout = mounted(1, parentOf)
  for (let size = 2; size <= n; size++)
    layout = only(layoutWeb([session(size, parentOf)], { previous: layout.positions }))
  return layout
}

/** Pairs whose disc-plus-label blocks intersect, as "a/b". */
const stacked = (n: number, parentOf: ParentOf, { positions }: IslandLayout): string[] => {
  const discs = session(n, parentOf).agents.map((a) => {
    const at = positions.get(nodeKey('s-1', a.id)) as Point
    return { ...at, id: a.id, radius: nodeSizePx(a.depth, false) / 2 }
  })
  return discs.flatMap((a, i) =>
    discs
      .slice(i + 1)
      .filter((b) => {
        const besides = Math.abs(a.x - b.x) >= a.radius + b.radius + 2 * LABEL_SIDE_PX
        const [upper, lower] = a.y - a.radius <= b.y - b.radius ? [a, b] : [b, a]
        return !besides && lower.y - lower.radius < upper.y + upper.radius + LABEL_BELOW_PX
      })
      .map((b) => `${a.id}/${b.id}`),
  )
}

describe.each(SHAPES)('a %s mounted at once, alone in the pane', (_name, parentOf) => {
  it.each([2, 3])('draws a worker of %i big enough on screen to tap', (n) => {
    const zoom = denseFitZoom([mounted(n, parentOf)])
    expect(nodeSizePx(1, false) * zoom).toBeGreaterThanOrEqual(MIN_TAP_PX)
  })

  // The floors of a session grown one agent at a time (layout.grow.test.ts). A chain of 4 lands a
  // tenth of a px under MIN_TAP_PX, grown or mounted: spots are PLACE_STEP_PX apart.
  it.each([
    [4, 0.99],
    [5, 0.64],
    [24, 0.33],
  ])('fits the pane with %i agents at zoom %f or more', (n, zoom) => {
    expect(denseFitZoom([mounted(n, parentOf)])).toBeGreaterThanOrEqual(zoom)
  })

  it.each([8, 16, 24])('spreads %i agents wider than tall', (n) => {
    const { width, height } = mounted(n, parentOf).bounds
    expect(width).toBeGreaterThan(height)
  })

  it('stacks no disc or label at any size up to the dense look', () => {
    for (let n = 1; n <= DENSE_NODE_COUNT; n++)
      expect(stacked(n, parentOf, mounted(n, parentOf)), `${n} agents`).toEqual([])
  })
})

// `round` is the zoom the web fitted at when a mount grew round (12ed227), at its luckiest; a 5%
// smaller fit is let through.
it.each<[string, number, ParentOf, number]>([
  ['chain of 9', 9, chain, 0.461],
  ['fan of 14', 14, fan, 0.369],
  ['fan of 15', 15, fan, 0.369],
  ['planner tree of 5', 5, planners, 0.655],
  ['planner tree of 7', 7, planners, 0.476],
  ['binary tree of 5', 5, binary, 0.655],
])('a %s fits the pane as large as a round one did', (_name, n, parentOf, round) => {
  expect(denseFitZoom([mounted(n, parentOf)])).toBeGreaterThanOrEqual(round * 0.95)
})

it.each<[string, ParentOf]>([
  ['chain', chain],
  ['fan', fan],
])('a %s mounted at once looks as if its agents had come one at a time', (_name, parentOf) => {
  const [once, one] = [mounted(12, parentOf), grown(12, parentOf)]
  // A mount starts at the row's left end, so only the offsets inside the island are alike.
  for (const [key, { x, y }] of one.positions) {
    const at = once.positions.get(key) as Point
    expect(at.x - once.bounds.x).toBeCloseTo(x - one.bounds.x, 6)
    expect(at.y - once.bounds.y).toBeCloseTo(y - one.bounds.y, 6)
  }
})

it('mounts a session by no Math.hypot or Math.pow, whose last bits differ between JS engines', () => {
  const spies = [vi.spyOn(Math, 'hypot'), vi.spyOn(Math, 'pow')]
  try {
    mounted(12, planners)
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
})
