// edge-deck#166: a session alone in the pane whose agents all arrive at once (a mount) takes the
// pane's shape, as one that grows an agent at a time does. The Agents pane is far wider than tall,
// so a round web of a few agents draws them under MIN_TAP_PX, where a tap only zooms.
// edge-deck#167: sessions that share the pane take the shape that fits their row largest.
import { describe, expect, it, vi } from 'vitest'
import type { GraphAgent, Island } from '../types'
import {
  ISLAND_GAP_PX,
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

const session = (n: number, parentOf: ParentOf, sessionId = 's-1'): Island => {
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
    sessionId,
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
const stacked = (
  n: number,
  parentOf: ParentOf,
  { sessionId, positions }: IslandLayout,
): string[] => {
  const discs = session(n, parentOf).agents.map((a) => {
    const at = positions.get(nodeKey(sessionId, a.id)) as Point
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

/** Sessions `s-1`, `s-2`, ... of these sizes, all of one shape. */
const webOf = (sizes: readonly number[], parentOf: ParentOf): Island[] =>
  sizes.map((n, i) => session(n, parentOf, `s-${i + 1}`))

/** A first session that mounted alone, and the web once the others join it. */
const joined = (
  sizes: readonly [number, ...number[]],
  parentOf: ParentOf,
): { readonly alone: IslandLayout; readonly web: readonly IslandLayout[] } => {
  const alone = mounted(sizes[0], parentOf)
  return { alone, web: layoutWeb(webOf(sizes, parentOf), { previous: alone.positions }) }
}

describe('sessions mounted at once that share the pane', () => {
  // `round` is the zoom each web fitted at when every session grew round (147d283).
  it.each<[string, number[], ParentOf, number]>([
    ['six fans of 4', [4, 4, 4, 4, 4, 4], fan, 0.203],
    ['four fans of 6', [6, 6, 6, 6], fan, 0.306],
    ['fans of 12 and 3', [12, 3], fan, 0.365],
    ['two binary trees of 12', [12, 12], binary, 0.29],
  ])('%s fit the pane at least a tenth larger than round ones', (_name, sizes, parentOf, round) => {
    expect(denseFitZoom(layoutWeb(webOf(sizes, parentOf)))).toBeGreaterThanOrEqual(round * 1.1)
  })

  // Webs whose sessions, placed one agent at a time, fit up to a quarter smaller than round.
  it.each<[string, number[], ParentOf, number]>([
    ['planner trees of 7, 4 and 4', [7, 4, 4], planners, 0.476],
    ['planner trees of 7, 7 and 3', [7, 7, 3], planners, 0.4496],
    ['planner trees of 7, 3 and 3', [7, 3, 3], planners, 0.4757],
    ['two planner trees of 3', [3, 3], planners, 0.6841],
  ])('%s still fit as large as round ones', (_name, sizes, parentOf, round) => {
    expect(denseFitZoom(layoutWeb(webOf(sizes, parentOf)))).toBeGreaterThanOrEqual(round * 0.999)
  })

  // `round` is the zoom each web fitted at when the first session mounted round (cbe4ebb).
  it.each<[string, [number, number], ParentOf, number]>([
    ['chains of 8', [8, 8], chain, 0.462],
    ['fans of 8', [8, 8], fan, 0.471],
    ['planner trees of 8', [8, 8], planners, 0.476],
    ['planner trees of 16 and 4', [16, 4], planners, 0.155],
  ])('%s, the second joining the first, fit nearly as large as round', (_n, sizes, tree, round) => {
    expect(denseFitZoom(joined(sizes, tree).web)).toBeGreaterThanOrEqual(round * 0.85)
  })

  it('leaves a session where it is when others join it', () => {
    const { alone, web } = joined([9, 6, 4], planners)
    expect([...(web[0] as IslandLayout).positions]).toEqual([...alone.positions])
  })

  it.each(SHAPES)('stacks no disc or label of a %s, and keeps the row', (_name, parentOf) => {
    for (const sizes of [
      [12, 12],
      [14, 7, 3],
      [8, 8, 8],
      [6, 6, 6, 6],
      [2, 1, 1],
    ] as const) {
      for (const web of [layoutWeb(webOf(sizes, parentOf)), joined(sizes, parentOf).web]) {
        web.forEach((layout, i) => {
          expect(stacked(sizes[i] as number, parentOf, layout), `${sizes}`).toEqual([])
          const next = web[i + 1]
          if (next === undefined) return
          const gap = next.bounds.x - layout.bounds.x - layout.bounds.width
          expect(gap).toBeGreaterThanOrEqual(ISLAND_GAP_PX - 1e-6)
        })
      }
    }
  })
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

it('lays sessions that share the pane out the same whatever Math.hypot and Math.pow give', () => {
  // d3-force works out a default with Math.pow, which the layout overrides.
  const web = webOf([8, 4, 3], planners)
  const before = layoutWeb(web)
  const spies = [
    vi.spyOn(Math, 'hypot').mockReturnValue(NaN),
    vi.spyOn(Math, 'pow').mockReturnValue(NaN),
  ]
  try {
    expect(layoutWeb(web)).toEqual(before)
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
})
