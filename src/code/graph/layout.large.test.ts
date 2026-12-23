// edge-deck#127: a large dense web laid out at once stays big enough on the Agents pane to read,
// keeps each dispatcher's workers by it, and is worked out without stalling the window.
import { describe, expect, it } from 'vitest'
import type { Island } from '../types'
import {
  DENSE_COLLIDE_GAP_PX,
  denseFitZoom,
  layoutWeb,
  type IslandLayout,
  type Point,
} from './layout'
import {
  HALO_SCREEN_PX,
  MIN_DENSE_FIT_ZOOM,
  NEEDS_YOU_TAG,
  agentLabel,
  denseLabelRoom,
  nodeKey,
  nodeSizePx,
} from './rules'

/** Float noise, px. */
const EPS = 1e-6

/** Agent id -> parent id; agent 1 is the root. */
type ParentOf = (id: number) => number

/** A session of n agents, each after the first under `parentOf` it. */
const session = (sessionId: string, n: number, parentOf: ParentOf): Island => {
  const depths = new Map<number, number>()
  const agents = Array.from({ length: n }, (_, i) => {
    const id = i + 1
    const parent = id === 1 ? null : parentOf(id)
    const depth = parent === null ? 0 : (depths.get(parent) as number) + 1
    depths.set(id, depth)
    return {
      id,
      parent,
      kind: 'subagent',
      role: 'worker',
      chargeKey: null,
      name: null,
      state: 'working' as const,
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

/** A seeded 0..1 generator, so every "random" tree is the same on every run. */
const seeded = (seed: number): (() => number) => {
  let state = seed
  return () => {
    state = (1664525 * state + 1013904223) % 2 ** 32
    return state / 2 ** 32
  }
}

const MOST_AGENTS = 300

/** Every agent joins a random earlier one, at any depth. */
const random = (seed: number): ParentOf => {
  const next = seeded(seed)
  const parents = Array.from({ length: MOST_AGENTS }, (_, i) => 1 + Math.floor(next() * i))
  return (id) => parents[id - 1] as number
}

const branching =
  (by: number): ParentOf =>
  (id) =>
    Math.floor((id - 2) / by) + 1
const star: ParentOf = () => 1
const chain: ParentOf = (id) => id - 1
/** The root's planners, each of which dispatches the next four agents. */
const planners: ParentOf = (id) => ((id - 2) % 5 === 0 ? 1 : id - ((id - 2) % 5))

const SHAPES: [string, ParentOf][] = [
  ['a star', star],
  ['a chain', chain],
  ['planners with four workers each', planners],
  ['a tree of two each', branching(2)],
  ['a tree of three each', branching(3)],
  ['a tree of eight each', branching(8)],
  ['a random tree', random(7919)],
  ['another random tree', random(15838)],
]

const layOut = (islands: readonly Island[]): IslandLayout[] => layoutWeb(islands, { dense: true })

interface Disc extends Point {
  readonly id: number
  readonly radius: number
}

const discsOf = (island: Island, layout: IslandLayout): Disc[] =>
  island.agents.map((a) => ({
    ...(layout.positions.get(nodeKey(island.sessionId, a.id)) as Point),
    id: a.id,
    radius: nodeSizePx(a.depth, true) / 2,
  }))

/** A disc's room for its neighbour's halo (its reach at the fit floor), px. */
const CLEAR_PX = DENSE_COLLIDE_GAP_PX - HALO_SCREEN_PX

/** Pairs of discs closer than a halo needs, and discs under the root's name. */
const crowded = (island: Island, layout: IslandLayout): string[] => {
  const discs = discsOf(island, layout)
  const [root] = discs
  const [rootAgent] = island.agents
  if (!root || !rootAgent) throw new Error('no root')
  const room = denseLabelRoom(agentLabel(rootAgent), 0, NEEDS_YOU_TAG)
  const top = root.y + root.radius
  return discs.flatMap((a, i) => {
    const x = Math.min(Math.max(a.x, root.x - room.width / 2), root.x + room.width / 2)
    const y = Math.min(Math.max(a.y, top), top + room.below)
    const isUnder = a !== root && Math.hypot(a.x - x, a.y - y) < a.radius - EPS
    return [
      ...(isUnder ? [`${a.id} under the name`] : []),
      ...discs
        .slice(i + 1)
        .filter((b) => Math.hypot(a.x - b.x, a.y - b.y) < a.radius + b.radius + CLEAR_PX - EPS)
        .map((b) => `${a.id} by ${b.id}`),
    ]
  })
}

describe.each(SHAPES)('%s laid out at once', (_name, parentOf) => {
  it.each([25, 60, 120, 200, MOST_AGENTS])(
    'fits the pane at or above MIN_DENSE_FIT_ZOOM with %i agents, crowding no disc or root name',
    (n) => {
      const island = session('s-1', n, parentOf)
      const [layout] = layOut([island])
      if (!layout) throw new Error('no layout')
      expect(denseFitZoom([layout])).toBeGreaterThanOrEqual(MIN_DENSE_FIT_ZOOM)
      expect(crowded(island, layout)).toEqual([])
    },
  )

  it('draws 120 agents well above the floor', () => {
    // The smallest disc, 48px, is then at least 21px on screen; it was 11 to 20.
    expect(denseFitZoom(layOut([session('s-1', 120, parentOf)]))).toBeGreaterThanOrEqual(0.45)
  })
})

it.each<[string, ParentOf]>([
  ['planners with four workers each', planners],
  ['a tree of eight each', branching(8)],
])('keeps the workers of %s by their own dispatcher', (_name, parentOf) => {
  const island = session('s-1', 120, parentOf)
  const discs = discsOf(island, layOut([island])[0] as IslandLayout)
  const at = new Map(discs.map((d) => [d.id, d]))
  const dispatchers = [...new Set(island.edges.map((e) => e.parent))].filter((id) => id !== 1)
  const workers = island.edges.filter((e) => e.parent !== 1)
  const isByOwn = workers.filter(({ parent, child }) => {
    const from = at.get(child) as Disc
    const far = (id: number): number => {
      const to = at.get(id) as Disc
      return Math.hypot(from.x - to.x, from.y - to.y)
    }
    // Nearer its own than three in four of the others.
    const nearer = dispatchers.filter((id) => id !== parent && far(id) < far(parent))
    return nearer.length <= dispatchers.length / 4
  })
  expect(isByOwn.length / workers.length).toBeGreaterThanOrEqual(0.9)
})

describe('large sessions that share the pane, laid out at once', () => {
  // `before` is the zoom each fitted at when a simulation placed them.
  it.each<[string, number, number, ParentOf, number]>([
    ['3 trees of 40', 3, 40, branching(3), 0.486],
    ['6 trees of 50', 6, 50, branching(8), 0.221],
    ['15 trees of 20', 15, 20, branching(3), 0.251],
    ['3 stars of 100', 3, 100, star, 0.295],
  ])('%s fit no smaller than they did', (_name, count, n, parentOf, before) => {
    const islands = Array.from({ length: count }, (_, i) => session(`s-${i + 1}`, n, parentOf))
    const layouts = layOut(islands)
    expect(denseFitZoom(layouts)).toBeGreaterThanOrEqual(before)
    islands.forEach((island, i) => {
      expect(crowded(island, layouts[i] as IslandLayout)).toEqual([])
    })
  })
})

it('lays out agents whose edges form a loop or lead nowhere, each once', () => {
  const island = session('s-1', 30, star)
  const edges = [
    ...island.edges.filter((e) => e.child < 28),
    { parent: 29, child: 28, kind: 'dispatch' },
    { parent: 28, child: 29, kind: 'dispatch' },
    { parent: 99, child: 30, kind: 'dispatch' },
  ]
  const odd = { ...island, edges }
  const [layout] = layOut([odd])
  if (!layout) throw new Error('no layout')
  expect(layout.positions.size).toBe(30)
  expect(crowded(odd, layout)).toEqual([])
})

it.each(SHAPES)('lays out %s of 300 agents without freezing the window', (_name, parentOf) => {
  const island = session('s-1', MOST_AGENTS, parentOf)
  const start = performance.now()
  layOut([island])
  // Under 0.1 s in the app. The bound is loose so that a slow machine under coverage still passes.
  expect(performance.now() - start).toBeLessThan(3000)
})
