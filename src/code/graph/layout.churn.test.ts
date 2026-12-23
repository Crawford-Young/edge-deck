// edge-deck#128: in a dense web agents and sessions leave and join while the rest keep their
// places, and a worker whose dispatcher goes hangs under the nearest agent left, one step
// shallower, so its disc grows where it is. None of it may leave a disc under a root's name or on
// another disc.
import { describe, expect, it } from 'vitest'
import type { Island } from '../types'
import {
  DENSE_COLLIDE_GAP_PX,
  DENSE_ISLAND_GAP_PX,
  denseFitZoom,
  layoutWeb,
  type IslandLayout,
  type Point,
} from './layout'
import {
  BLOCKED_TAG,
  MIN_DENSE_FIT_ZOOM,
  NEEDS_YOU_TAG,
  agentLabel,
  denseLabelRoom,
  isDense,
  nodeKey,
  nodeSizePx,
} from './rules'

/** Float noise, px. */
const EPS = 1e-6

/** One agent of a churning session: its id and who dispatched it. */
interface Member {
  readonly id: number
  readonly parent: number | null
}
interface Session {
  readonly id: string
  readonly members: readonly Member[]
}

const islandOf = ({ id, members }: Session, rootName = 'worker'): Island => {
  const parentOf = new Map(members.map((m) => [m.id, m.parent]))
  const depth = (at: number): number => {
    const parent = parentOf.get(at) ?? null
    return parent === null ? 0 : 1 + depth(parent)
  }
  return {
    sessionId: id,
    startedAtMs: null,
    sessionCostUsd: null,
    agents: members.map((m) => ({
      id: m.id,
      parent: m.parent,
      kind: 'subagent',
      role: m.parent === null ? rootName : 'worker',
      chargeKey: null,
      name: null,
      state: 'working',
      costUsd: null,
      contextPct: null,
      depth: depth(m.id),
      focus: null,
    })),
    edges: members.flatMap((m) =>
      m.parent === null ? [] : [{ parent: m.parent, child: m.id, kind: 'dispatch' }],
    ),
  }
}

/** A session of n agents; agent i's parent is the (i-2)/branch-th earlier agent. */
const tree = (id: string, n: number, branch: number): Session => ({
  id,
  members: Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    parent: i === 0 ? null : Math.floor((i - 1) / branch) + 1,
  })),
})

const positionsOf = (layouts: readonly IslandLayout[]): Map<string, Point> =>
  new Map(layouts.flatMap((l) => [...l.positions]))

/** Every disc that is under a root's name or on another disc, as "session: what". */
const covered = (
  islands: readonly Island[],
  layouts: readonly IslandLayout[],
  tag = NEEDS_YOU_TAG,
): string[] => {
  const at = positionsOf(layouts)
  return islands.flatMap(({ sessionId, agents }) => {
    const discs = agents.map((a) => ({
      ...(at.get(nodeKey(sessionId, a.id)) as Point),
      agent: a,
      radius: nodeSizePx(a.depth, true) / 2,
    }))
    const root = discs.find((d) => d.agent.depth === 0) as (typeof discs)[number]
    const room = denseLabelRoom(agentLabel(root.agent), 0, tag)
    const top = root.y + root.radius
    const under = discs.filter((d) => {
      const x = Math.min(Math.max(d.x, root.x - room.width / 2), root.x + room.width / 2)
      const y = Math.min(Math.max(d.y, top), top + room.below)
      return d !== root && Math.hypot(d.x - x, d.y - y) < d.radius - EPS
    })
    const stacked = discs.flatMap((a, i) =>
      discs
        .slice(i + 1)
        .filter((b) => Math.hypot(a.x - b.x, a.y - b.y) < a.radius + b.radius - EPS)
        .map((b) => `${sessionId}: ${a.agent.id} on ${b.agent.id}`),
    )
    return [...under.map((d) => `${sessionId}: ${d.agent.id} under the name`), ...stacked]
  })
}

/** A seeded 0..1 generator, so every "random" churn is the same on every run. */
const seeded = (seed: number): (() => number) => {
  let state = seed
  return () => {
    state = (1664525 * state + 1013904223) % 2 ** 32
    return state / 2 ** 32
  }
}

/**
 * `steps` webs of `count` sessions of about `size` agents. At each step up to two agents of a
 * session finish and up to two join, and now and then a whole session ends and another starts.
 * A gone agent's workers hang under its own dispatcher, as the engine's graph draws them.
 */
const churn = (count: number, size: number, steps: number, seed: number): Session[][] => {
  const random = seeded(seed)
  const pick = <T>(all: readonly T[]): T => all[Math.floor(random() * all.length)] as T
  let nextId = 1
  let nextSession = 1
  const joined = (members: readonly Member[]): Member[] => [
    ...members,
    { id: nextId++, parent: members.length === 0 ? null : pick(members).id },
  ]
  const started = (): Session => {
    let members: Member[] = []
    while (members.length < size) members = joined(members)
    return { id: `s-${nextSession++}`, members }
  }
  const left = (members: readonly Member[]): Member[] => {
    const gone = pick(members.slice(1))
    return members
      .filter((m) => m !== gone)
      .map((m) => (m.parent === gone.id ? { ...m, parent: gone.parent } : m))
  }
  let web = Array.from({ length: count }, started)
  return Array.from({ length: steps }, (_, step) => {
    if (step === 0) return web
    web = web.map(({ id, members }) => {
      let now = [...members]
      for (let i = 0; i < 2; i++) if (now.length > 2 && random() < 0.4) now = left(now)
      for (let i = 0; i < 2; i++) if (now.length < size && random() < 0.7) now = joined(now)
      return { id, members: now }
    })
    if (count > 1 && random() < 0.15) web = [...web.slice(1), started()]
    return web
  })
}

describe.each([
  ['one session of 40', 1, 40],
  ['3 sessions of 12', 3, 12],
  ['6 sessions of 8', 6, 8],
  ['6 sessions of 20', 6, 20],
  ['10 sessions of 6', 10, 6],
])('a dense web of %s whose agents and sessions leave and join', (_name, count, size) => {
  it.each([7919, 15838, 23757])('covers no disc at any step (seed %i)', (seed) => {
    let previous: ReadonlyMap<string, Point> = new Map()
    const bad: string[] = []
    churn(count, size, 25, seed).forEach((sessions, step) => {
      const islands = sessions.map((s) => islandOf(s))
      expect(isDense(islands.reduce((sum, i) => sum + i.agents.length, 0))).toBe(true)
      const layouts = layoutWeb(islands, { dense: true, previous })
      bad.push(...covered(islands, layouts).map((what) => `step ${step}, ${what}`))
      previous = positionsOf(layouts)
    })
    expect(bad).toEqual([])
  })
})

describe('many small dense sessions laid out at once', () => {
  it.each([
    [3, 9, 3],
    [5, 6, 3],
    [6, 20, 8],
    [9, 8, 2],
    [10, 12, 3],
    [12, 10, 8],
  ])(
    '%i of %i agents at branch %i: every name is clear, and the web still fits at the floor',
    (count, n, branch) => {
      const islands = Array.from({ length: count }, (_, i) =>
        islandOf(tree(`s-${i + 1}`, n, branch)),
      )
      const layouts = layoutWeb(islands, { dense: true })
      expect(covered(islands, layouts)).toEqual([])
      expect(denseFitZoom(layouts)).toBeGreaterThanOrEqual(MIN_DENSE_FIT_ZOOM)
    },
  )
})

describe('a survivor that would now be covered', () => {
  /** What moved between two layouts, and by how much. */
  const movesOf = (before: ReadonlyMap<string, Point>, after: ReadonlyMap<string, Point>) =>
    [...before].flatMap(([key, p]) => {
      const now = after.get(key)
      if (now === undefined || (now.x === p.x && now.y === p.y)) return []
      return [{ key, dx: now.x - p.x, dy: now.y - p.y }]
    })

  /** A root with leaves enough for a dense web, and two workers three steps down. */
  const deep: readonly Member[] = [
    { id: 1, parent: null },
    { id: 2, parent: 1 },
    { id: 3, parent: 2 },
    { id: 4, parent: 3 },
    { id: 5, parent: 3 },
    ...Array.from({ length: 21 }, (_, i) => ({ id: 6 + i, parent: 1 })),
  ]
  const key = (id: number): string => nodeKey('s-1', id)
  /** Agents far from anything, but 4 and 5 packed as near as depth-3 discs may be. */
  const packed = new Map<string, Point>([
    ...deep.map((m): [string, Point] => [key(m.id), { x: 200 * m.id, y: 0 }]),
    [key(1), { x: 0, y: 0 }],
    [key(4), { x: 0, y: -400 }],
    [key(5), { x: nodeSizePx(3, true) + DENSE_COLLIDE_GAP_PX, y: -400 }],
  ])
  /** Agents 2 and 3 have finished and gone: 4 and 5 hang under the root, two steps shallower. */
  const rehung = deep
    .filter((m) => m.id !== 2 && m.id !== 3)
    .map((m) => (m.parent === 3 ? { ...m, parent: 1 } : m))

  it('moves off the disc it grew into, right or down, and nothing else moves', () => {
    const island = islandOf({ id: 's-1', members: rehung })
    const [layout] = layoutWeb([island], { dense: true, previous: packed })
    if (!layout) throw new Error('no layout')
    expect(covered([island], [layout])).toEqual([])
    const moves = movesOf(packed, layout.positions)
    expect(moves).toHaveLength(1)
    const [move] = moves
    expect([key(4), key(5)]).toContain(move?.key)
    expect(move?.dx).toBeGreaterThanOrEqual(0)
    expect(move?.dy).toBeGreaterThanOrEqual(0)
    // Settled again, it stays put.
    const [again] = layoutWeb([island], { dense: true, previous: layout.positions })
    expect(again?.positions).toEqual(layout.positions)
  })

  it('stays where it is when its bigger disc still touches nothing', () => {
    const roomy = new Map(packed).set(key(5), { x: 300, y: -400 })
    const [layout] = layoutWeb([islandOf({ id: 's-1', members: rehung })], {
      dense: true,
      previous: roomy,
    })
    expect(movesOf(roomy, layout?.positions ?? new Map())).toEqual([])
  })

  it('re-hangs a whole session of 400 at once without freezing the window', () => {
    // Every worker comes to hang under the root, so most discs grow onto a neighbour.
    const nested = tree('s-1', 400, 2)
    const previous = positionsOf(layoutWeb([islandOf(nested)], { dense: true }))
    const flat = nested.members.map((m) => (m.parent === null ? m : { ...m, parent: 1 }))
    const island = islandOf({ id: 's-1', members: flat })
    const start = performance.now()
    const layouts = layoutWeb([island], { dense: true, previous })
    // About 0.1 s; a search of the whole island by each covered disc took 29 s. The bound is loose
    // so that a slow machine under coverage still passes.
    expect(performance.now() - start).toBeLessThan(3000)
    expect(covered([island], layouts)).toEqual([])
    const moves = movesOf(previous, positionsOf(layouts))
    expect(moves.length).toBeGreaterThan(200)
    expect(Math.min(...moves.flatMap((m) => [m.dx, m.dy]))).toBeGreaterThanOrEqual(0)
    // The moved discs fill the island's edges: a line of them would fit far smaller.
    expect(denseFitZoom(layouts)).toBeGreaterThanOrEqual(0.23)
  }, 60_000)

  it("moves out from under a root's name that got longer, right or down", () => {
    // A cloud root named "ab" is as wide as its "blocked" tag, 240; a longer title takes 288.
    const session = tree('s-1', 26, 25)
    const short = islandOf(session, 'ab')
    const long = islandOf(session, 'a much longer synthetic title')
    const beside = new Map<string, Point>(
      session.members.map((m) => [key(m.id), { x: 200 * m.id, y: 0 }]),
    )
      .set(key(1), { x: 0, y: 0 })
      .set(key(2), { x: 120 + nodeSizePx(1, true) / 2 + 2, y: 120 })
    const options = { dense: true, tag: BLOCKED_TAG }
    const before = layoutWeb([short], { ...options, previous: beside })
    expect(movesOf(beside, positionsOf(before))).toEqual([])
    const after = layoutWeb([long], { ...options, previous: beside })
    expect(covered([long], after, BLOCKED_TAG)).toEqual([])
    const moves = movesOf(beside, positionsOf(after))
    expect(moves.map((m) => m.key)).toEqual([key(2)])
    expect(moves[0]?.dx).toBeGreaterThanOrEqual(0)
    expect(moves[0]?.dy).toBeGreaterThanOrEqual(0)
  })

  it('that moves pushes the next session right or down, whole, a gap away', () => {
    const next = islandOf(tree('s-2', 4, 3))
    const [alone] = layoutWeb([next], { dense: true })
    if (!alone) throw new Error('no layout')
    const right = Math.max(...[...packed.values()].map((p) => p.x)) + nodeSizePx(1, true) / 2
    const dx = right + DENSE_ISLAND_GAP_PX - alone.bounds.x
    const beside = new Map([...alone.positions].map(([k, p]) => [k, { x: p.x + dx, y: p.y }]))
    // Agent 5 sits at the island's right edge, 4 just left of it.
    const edge = right - nodeSizePx(1, true) / 2
    const previous = new Map([...packed, ...beside])
      .set(key(26), { x: 0, y: -800 })
      .set(key(5), { x: edge, y: 0 })
      .set(key(4), { x: edge - nodeSizePx(3, true) - DENSE_COLLIDE_GAP_PX, y: 0 })
    const islands = [islandOf({ id: 's-1', members: rehung }), next]
    const layouts = layoutWeb(islands, { dense: true, previous })
    expect(covered(islands, layouts)).toEqual([])
    for (const move of movesOf(previous, positionsOf(layouts))) {
      expect(move.dx).toBeGreaterThanOrEqual(-EPS)
      expect(move.dy).toBeGreaterThanOrEqual(-EPS)
    }
    const [a, b] = layouts.map((l) => l.bounds)
    if (!a || !b) throw new Error('no layout')
    const besides = b.x - (a.x + a.width) >= DENSE_ISLAND_GAP_PX - EPS
    const below = b.y - (a.y + a.height) >= DENSE_ISLAND_GAP_PX - EPS
    expect(besides || below).toBe(true)
  })
})
