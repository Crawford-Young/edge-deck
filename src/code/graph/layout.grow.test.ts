// edge-deck#3: finished workers stay in the web, so a long session's island only grows, mostly
// one worker at a time around survivors that keep their places.
import { describe, expect, it, vi } from 'vitest'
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
  MIN_TAP_PX,
  NEEDS_YOU_TAG,
  agentLabel,
  denseLabelRoom,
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

    it.each([60, 120])('still fits %i agents at or above MIN_DENSE_FIT_ZOOM', (n) => {
      expect(denseFitZoom([grow(n, shape)])).toBeGreaterThanOrEqual(MIN_DENSE_FIT_ZOOM)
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

/** Agent id -> parent id, for one session's tree. */
type ParentOf = (id: number) => number | null

/** A seeded 0..1 generator, so every "random" tree is the same on every run. */
const seeded = (seed: number): (() => number) => {
  let state = seed
  return () => {
    state = (1664525 * state + 1013904223) % 2 ** 32
    return state / 2 ** 32
  }
}

/** The director's planners, each of which dispatches the next four agents. */
const planners: ParentOf = (id) => {
  if (id === 1) return null
  const nth = (id - 2) % 5
  return nth === 0 ? 1 : id - nth
}

/** A tree of depth 2: planners arrive at random and later workers join a random one. */
const depthTwo = (seed: number): ParentOf => {
  const random = seeded(seed)
  const known: number[] = []
  const parents = Array.from({ length: 120 }, (_, i) => {
    if (i === 0) return null
    if (known.length === 0 || random() < 0.25) {
      known.push(i + 1)
      return 1
    }
    return known[Math.floor(random() * known.length)] as number
  })
  return (id) => parents[id - 1] ?? null
}

/** Every agent joins a random earlier one, at any depth. */
const anyTree = (seed: number): ParentOf => {
  const random = seeded(seed)
  const parents = Array.from({ length: 120 }, (_, i) =>
    i === 0 ? null : 1 + Math.floor(random() * i),
  )
  return (id) => parents[id - 1] ?? null
}

/** The first n agents of a tree, as one session. */
const treeOf = (n: number, parentOf: ParentOf): Island => {
  const depths = new Map<number, number>()
  const base = session(n, 'star')
  const agents = base.agents.map((a) => {
    const parent = parentOf(a.id)
    const depth = parent === null ? 0 : (depths.get(parent) as number) + 1
    depths.set(a.id, depth)
    return { ...a, parent, depth }
  })
  return {
    ...base,
    agents,
    edges: agents.flatMap((a) =>
      a.parent === null ? [] : [{ parent: a.parent, child: a.id, kind: 'dispatch' as const }],
    ),
  }
}

interface Disc extends Point {
  readonly id: number
  readonly depth: number
  readonly radius: number
}

const discsOf = (island: Island, layout: IslandLayout): Disc[] =>
  island.agents.map((a) => {
    const at = layout.positions.get(nodeKey(island.sessionId, a.id)) as Point
    const dense = isDense(island.agents.length)
    return { ...at, id: a.id, depth: a.depth, radius: nodeSizePx(a.depth, dense) / 2 }
  })

/** Pairs whose disc-plus-label blocks intersect in the normal look, as "a/b". */
const stacked = (discs: readonly Disc[]): string[] =>
  pairs(discs)
    .filter(([a, b]) => {
      const besides = Math.abs(a.x - b.x) >= a.radius + b.radius + 2 * LABEL_SIDE_PX
      const [upper, lower] = a.y - a.radius <= b.y - b.radius ? [a, b] : [b, a]
      return !besides && lower.y - lower.radius < upper.y + upper.radius + LABEL_BELOW_PX
    })
    .map(([a, b]) => `${a.id}/${b.id}`)

const SEEDS = Array.from({ length: 20 }, (_, i) => (i + 1) * 7919)

describe.each<[string, ParentOf[]]>([
  ['planner-shaped session', [planners]],
  ['depth-2 trees', SEEDS.map(depthTwo)],
  ['random trees', SEEDS.map(anyTree)],
])('%s grown one worker at a time in the normal look', (_name, trees) => {
  it('stack no disc or label at any size from 1 to 24, and move no survivor', () => {
    const bad: string[] = []
    trees.forEach((parentOf, tree) => {
      let previous: ReadonlyMap<string, Point> = new Map()
      for (let n = 1; n <= DENSE_NODE_COUNT; n++) {
        const island = treeOf(n, parentOf)
        const layout = only(layoutWeb([island], { previous }))
        for (const [key, point] of previous) expect(layout.positions.get(key)).toEqual(point)
        for (const pair of stacked(discsOf(island, layout)))
          bad.push(`tree ${tree} at ${n}: ${pair}`)
        previous = layout.positions
      }
    })
    expect(bad).toEqual([])
  })
})

it.each<[string, ParentOf]>([
  ['planner-shaped', planners],
  ['depth-2', depthTwo(7919)],
  ['random', anyTree(7919)],
])('a %s session mounted at any size from 1 to 24 stacks no disc or label', (_name, parentOf) => {
  for (let n = 1; n <= DENSE_NODE_COUNT; n++) {
    const island = treeOf(n, parentOf)
    expect(stacked(discsOf(island, only(layoutWeb([island]))))).toEqual([])
  }
})

/** Discs that reach into the dense root's label room, by agent id. */
const underRootName = (island: Island, layout: IslandLayout): number[] => {
  const discs = discsOf(island, layout)
  const root = discs[0] as Disc
  const name = agentLabel(island.agents[0] as GraphAgent)
  const room = denseLabelRoom(name, 0, NEEDS_YOU_TAG)
  const top = root.y + root.radius
  return discs
    .slice(1)
    .filter((d) => {
      const x = Math.min(Math.max(d.x, root.x - room.width / 2), root.x + room.width / 2)
      const y = Math.min(Math.max(d.y, top), top + room.below)
      return Math.hypot(d.x - x, d.y - y) < d.radius - 1e-6
    })
    .map((d) => d.id)
}

describe.each<[string, ParentOf]>([
  ['planner-shaped', planners],
  ['depth-2', depthTwo(7919)],
  ['random', anyTree(7919)],
])("the root's name in a dense %s session", (_name, parentOf) => {
  it.each([25, 30, 60, 120])('has no disc under it when %i agents are laid out at once', (n) => {
    const island = treeOf(n, parentOf)
    const layout = only(layoutWeb([island], { dense: true }))
    expect(underRootName(island, layout)).toEqual([])
    const gaps = pairs(discsOf(island, layout)).map(
      ([a, b]) => Math.hypot(a.x - b.x, a.y - b.y) - a.radius - b.radius,
    )
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(DENSE_COLLIDE_GAP_PX - HALO_SCREEN_PX)
  })

  it('has no disc under it as the session grows from 25 to 120, and no survivor moves', () => {
    let previous: ReadonlyMap<string, Point> = new Map()
    for (let n = 25; n <= 120; n++) {
      const island = treeOf(n, parentOf)
      const layout = only(layoutWeb([island], { dense: true, previous }))
      for (const [key, point] of previous) expect(layout.positions.get(key)).toEqual(point)
      expect(underRootName(island, layout)).toEqual([])
      previous = layout.positions
    }
  })
})

it('curls a chain of 120 agents, grown one at a time, inside the fit floor', () => {
  // Each agent dispatches the next: placed only by nearness to its parent, it is one long line.
  let layout = only(layoutWeb([treeOf(25, (id) => (id === 1 ? null : id - 1))], { dense: true }))
  for (let n = 26; n <= 120; n++) {
    const island = treeOf(n, (id) => (id === 1 ? null : id - 1))
    layout = only(layoutWeb([island], { dense: true, previous: layout.positions }))
  }
  expect(denseFitZoom([layout])).toBeGreaterThanOrEqual(MIN_DENSE_FIT_ZOOM)
})

it('gives a dense root that arrives late a spot where its name covers no survivor', () => {
  const island = treeOf(30, planners)
  const whole = only(layoutWeb([island], { dense: true })).positions
  const previous = new Map([...whole].filter(([key]) => key !== nodeKey('s-1', 1)))
  const layout = only(layoutWeb([island], { dense: true, previous }))
  expect(underRootName(island, layout)).toEqual([])
})

it.each<[string, ParentOf]>([
  ['star', (id) => (id === 1 ? null : 1)],
  ['planner-shaped session', planners],
])(
  'places 370 agents that join a dense %s at once without freezing the window',
  (_name, parentOf) => {
    const { positions: previous } = only(layoutWeb([treeOf(30, parentOf)], { dense: true }))
    const island = treeOf(400, parentOf)
    const start = performance.now()
    const layout = only(layoutWeb([island], { dense: true, previous }))
    // About 0.1 s, or 1 s under coverage (`bun run test`), where hit-testing every spot against every
    // node took 65 s (star) and 20 s (planners). The bound leaves a slow machine room.
    expect(performance.now() - start).toBeLessThan(8000)
    for (const [key, point] of previous) expect(layout.positions.get(key)).toEqual(point)
    expect(underRootName(island, layout)).toEqual([])
    const gaps = pairs(discsOf(island, layout)).map(
      ([a, b]) => Math.hypot(a.x - b.x, a.y - b.y) - a.radius - b.radius,
    )
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(DENSE_COLLIDE_GAP_PX - HALO_SCREEN_PX)
  },
  60_000,
)

describe.each<[string, ParentOf]>([
  ['planner-shaped session', planners],
  ['star', (id) => (id === 1 ? null : 1)],
])('a %s grown one worker at a time in the normal look', (_name, parentOf) => {
  // The Agents pane is far wider than tall: a web that grows tall draws small, and its nodes fall
  // under MIN_TAP_PX, where a tap only zooms.
  const grown = (n: number): IslandLayout => {
    let layout = only(layoutWeb([treeOf(1, parentOf)]))
    for (let size = 2; size <= n; size++)
      layout = only(layoutWeb([treeOf(size, parentOf)], { previous: layout.positions }))
    return layout
  }

  it.each([
    [3, 1],
    [5, 0.64],
    [24, 0.33],
  ])('fits the pane with %i agents at zoom %f or more', (n, zoom) => {
    expect(denseFitZoom([grown(n)])).toBeGreaterThanOrEqual(zoom)
  })

  it.each([3, 4])('keeps a worker of %i big enough on screen to tap', (n) => {
    expect(nodeSizePx(1, false) * denseFitZoom([grown(n)])).toBeGreaterThanOrEqual(MIN_TAP_PX)
  })

  it.each([8, 16, 24])('spreads %i agents wider than tall', (n) => {
    const { width, height } = grown(n).bounds
    expect(width).toBeGreaterThan(height)
  })
})

/** Sessions `s-1`, `s-2`, ... of these sizes, all of one shape. */
const webOf = (sizes: readonly number[], parentOf: ParentOf): Island[] =>
  sizes.map((n, i) => ({ ...treeOf(n, parentOf), sessionId: `s-${i + 1}` }))

/** Every web the sessions pass through, each a root at first, one agent more at a time in turn. */
const grownInTurn = (
  sizes: readonly number[],
  parentOf: ParentOf,
): { readonly islands: readonly Island[]; readonly layouts: readonly IslandLayout[] }[] => {
  const steps = Array.from({ length: Math.max(...sizes) }, (_, i) => i + 1).flatMap((n) =>
    n === 1
      ? [sizes.map(() => 1)]
      : sizes.flatMap((size, k) =>
          n > size ? [] : [sizes.map((s, i) => Math.min(s, i <= k ? n : n - 1))],
        ),
  )
  let previous: ReadonlyMap<string, Point> = new Map()
  return steps.map((now) => {
    const islands = webOf(now, parentOf)
    const layouts = layoutWeb(islands, { previous })
    previous = new Map(layouts.flatMap((l) => [...l.positions]))
    return { islands, layouts }
  })
}

const star: ParentOf = (id) => (id === 1 ? null : 1)
const chain: ParentOf = (id) => (id === 1 ? null : id - 1)

describe('normal sessions side by side that grow one agent at a time', () => {
  // Sessions share one row, so each may be only its share of the pane's width. `round` is the zoom
  // the web fitted at when every session grew round (263e0bf); a 5% smaller fit is let through.
  it.each<[string, number[], ParentOf, number]>([
    ['two stars of 4', [4, 4], star, 0.638],
    ['two planner-shaped of 8', [8, 8], planners, 0.453],
    ['three stars of 4', [4, 4, 4], star, 0.498],
    ['three chains of 6', [6, 6, 6], chain, 0.45],
    ['four stars of 4', [4, 4, 4, 4], star, 0.37],
    ['four planner-shaped of 4', [4, 4, 4, 4], planners, 0.35],
    ['four stars of 6', [6, 6, 6, 6], star, 0.305],
    ['six stars of 4', [4, 4, 4, 4, 4, 4], star, 0.245],
    ['12, 6, 3 and 3, stars', [12, 6, 3, 3], star, 0.327],
  ])('%s fit the pane as large as round ones did', (_name, sizes, parentOf, round) => {
    const last = grownInTurn(sizes, parentOf).at(-1)
    expect(denseFitZoom(last?.layouts ?? [])).toBeGreaterThanOrEqual(round * 0.95)
  })

  it.each<[string, number[], number]>([
    ['12 beside 3', [12, 3], 0.45],
    ['20 beside 2', [20, 2], 0.35],
  ])('a star of %s still takes the width the small one leaves', (_name, sizes, zoom) => {
    const last = grownInTurn(sizes, star).at(-1)
    expect(denseFitZoom(last?.layouts ?? [])).toBeGreaterThanOrEqual(zoom)
  })

  it.each<[string, number[], ParentOf]>([
    ['four stars', [6, 6, 6, 6], star],
    ['three planner-shaped sessions', [8, 8, 8], planners],
    ['lopsided chains', [12, 6, 3, 3], chain],
    ['random trees', [12, 12], anyTree(7919)],
  ])(
    '%s stack no disc or label, and survivors move only right, whole',
    (_name, sizes, parentOf) => {
      let before: readonly IslandLayout[] = []
      for (const { islands, layouts } of grownInTurn(sizes, parentOf)) {
        const discs = islands.flatMap((island, i) => discsOf(island, layouts[i] as IslandLayout))
        expect(stacked(discs)).toEqual([])
        before.forEach((old, i) => {
          const now = (layouts[i] as IslandLayout).positions
          const moves = [...old.positions].map(([key, p]) => {
            const at = now.get(key) as Point
            expect(at.y).toBe(p.y)
            return at.x - p.x
          })
          expect(Math.min(...moves)).toBeGreaterThanOrEqual(0)
          expect(Math.max(...moves) - Math.min(...moves)).toBeLessThan(1e-6)
        })
        before = layouts
      }
    },
  )
})

it('places nothing by Math.hypot, whose last bits differ between JS engines', () => {
  const hypot = vi.spyOn(Math, 'hypot').mockReturnValue(NaN)
  try {
    grownInTurn([4, 4], planners)
    const dense = only(layoutWeb([treeOf(30, planners)], { dense: true }))
    layoutWeb([treeOf(31, planners)], { dense: true, previous: dense.positions })
    expect(hypot).not.toHaveBeenCalled()
  } finally {
    hypot.mockRestore()
  }
})

it.each<[string, ParentOf]>([
  ['planner-shaped sessions', planners],
  ['stars', (id) => (id === 1 ? null : 1)],
])('still fits four dense %s that grow side by side to 30 agents each', (_name, parentOf) => {
  // Sharing the pane, they wrap into rows: four islands each as wide as the pane would not fit it.
  let previous: ReadonlyMap<string, Point> = new Map()
  let layouts: readonly IslandLayout[] = []
  for (let n = 13; n <= 30; n++) {
    const islands = ['s-1', 's-2', 's-3', 's-4'].map((sessionId) => ({
      ...treeOf(n, parentOf),
      sessionId,
    }))
    layouts = layoutWeb(islands, { dense: true, previous })
    previous = new Map(layouts.flatMap((l) => [...l.positions]))
  }
  expect(denseFitZoom(layouts)).toBeGreaterThanOrEqual(MIN_DENSE_FIT_ZOOM)
})
