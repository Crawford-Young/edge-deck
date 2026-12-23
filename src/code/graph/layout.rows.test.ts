// edge-deck#46: past about 8 islands a dense web wraps its islands into rows, so a whole-web fit
// stays at or above MIN_DENSE_FIT_ZOOM on the Edge's Agents pane, and islands keep their places as
// islands come and go.
//
// Every number comes from the pure layout and React Flow's own fit maths (`getViewportForBounds`,
// what `fitView` runs), never from happy-dom, which lays nothing out.
import { getViewportForBounds } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import type { GraphAgent, Island } from '../types'
import { CLUSTER_PAD_PX, FIT_FRAME_PADDING, MAX_ZOOM, MIN_ZOOM } from './AgentWeb'
import {
  DENSE_FIT_VIEW_PX,
  DENSE_ISLAND_GAP_PX,
  FIT_FRAME_PAD_PX,
  ISLAND_GAP_PX,
  denseFitZoom,
  layoutWeb,
} from './layout'
import type { Bounds, IslandLayout, Point } from './layout'
import { MIN_DENSE_FIT_ZOOM, nodeKey } from './rules'

/** The Agents panel's canvas on the 2560x720 Edge (derived in layout.dense.test.ts). */
const PANE = { width: 1130, height: 534 }
const EPS = 1e-6

const agent = (id: number, depth: number, parent: number | null): GraphAgent => ({
  id,
  parent,
  kind: depth === 0 ? 'orchestrator' : 'subagent',
  role: 'worker',
  chargeKey: null,
  name: null,
  state: 'working',
  costUsd: null,
  contextPct: null,
  depth,
  focus: null,
})

/** A tree of n agents; agent i's parent is the (i-2)/branch-th earlier agent. */
const tree = (sessionId: string, n: number, branch: number): Island => {
  const agents: GraphAgent[] = []
  const edges: Island['edges'] = []
  const depthOf = new Map<number, number>()
  for (let i = 1; i <= n; i++) {
    const parent = i === 1 ? null : Math.floor((i - 2) / branch) + 1
    const depth = parent === null ? 0 : (depthOf.get(parent) ?? 0) + 1
    depthOf.set(i, depth)
    agents.push(agent(i, depth, parent))
    if (parent !== null) edges.push({ parent, child: i, kind: 'spawn' })
  }
  return { sessionId, startedAtMs: null, sessionCostUsd: null, agents, edges }
}

const islands = (count: number, n: number, branch: number): Island[] =>
  Array.from({ length: count }, (_, i) => tree(`s-${i + 1}`, n, branch))

const right = (b: Bounds): number => b.x + b.width
const bottom = (b: Bounds): number => b.y + b.height

/** The zoom a whole-web fit lands on: what `fitView` frames (every cluster target), in PANE. */
const fitZoom = (layouts: readonly IslandLayout[]): number => {
  const x = Math.min(...layouts.map((l) => l.bounds.x)) - CLUSTER_PAD_PX
  const y = Math.min(...layouts.map((l) => l.bounds.y)) - CLUSTER_PAD_PX
  const width = Math.max(...layouts.map((l) => right(l.bounds))) + CLUSTER_PAD_PX - x
  const height = Math.max(...layouts.map((l) => bottom(l.bounds))) + CLUSTER_PAD_PX - y
  return getViewportForBounds(
    { x, y, width, height },
    PANE.width,
    PANE.height,
    MIN_ZOOM,
    MAX_ZOOM,
    FIT_FRAME_PADDING,
  ).zoom
}

/** The fit the same islands would land on side by side in one row, a gap apart. */
const oneRowFitZoom = (layouts: readonly IslandLayout[], gap: number): number => {
  const width = layouts.reduce((sum, l) => sum + l.bounds.width, 0) + gap * (layouts.length - 1)
  const height = Math.max(...layouts.map((l) => l.bounds.height))
  return getViewportForBounds(
    { x: 0, y: 0, width: width + 2 * CLUSTER_PAD_PX, height: height + 2 * CLUSTER_PAD_PX },
    PANE.width,
    PANE.height,
    MIN_ZOOM,
    MAX_ZOOM,
    FIT_FRAME_PADDING,
  ).zoom
}

/** Whether two islands' bounds come closer than `gap` on both axes (float noise aside). */
const clash = (a: Bounds, b: Bounds, gap: number): boolean =>
  a.x < right(b) + gap - EPS &&
  b.x < right(a) + gap - EPS &&
  a.y < bottom(b) + gap - EPS &&
  b.y < bottom(a) + gap - EPS

const expectNoClash = (layouts: readonly IslandLayout[], gap: number): void => {
  layouts.forEach((a, i) => {
    for (const b of layouts.slice(i + 1)) {
      expect(clash(a.bounds, b.bounds, gap), `${a.sessionId} vs ${b.sessionId}`).toBe(false)
    }
  })
}

const positions = (layouts: readonly IslandLayout[]): Map<string, Point> => {
  const all = new Map<string, Point>()
  for (const l of layouts) for (const [k, p] of l.positions) all.set(k, p)
  return all
}

const byId = (layouts: readonly IslandLayout[], sessionId: string): IslandLayout => {
  const found = layouts.find((l) => l.sessionId === sessionId)
  if (!found) throw new Error(`no layout for ${sessionId}`)
  return found
}

/** Rows of a fresh layout: islands sharing a top, in reading order. */
const rowsOf = (layouts: readonly IslandLayout[]): IslandLayout[][] => {
  const rows = new Map<number, IslandLayout[]>()
  for (const l of layouts) {
    const top = [...rows.keys()].find((y) => Math.abs(y - l.bounds.y) < EPS) ?? l.bounds.y
    rows.set(top, [...(rows.get(top) ?? []), l])
  }
  return [...rows.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, row]) => [...row].sort((a, b) => a.bounds.x - b.bounds.x))
}

describe('denseFitZoom', () => {
  it('is the zoom React Flow fits every cluster target at on the Edge agent pane', () => {
    expect(FIT_FRAME_PAD_PX).toBe(CLUSTER_PAD_PX)
    for (const web of [islands(10, 12, 3), islands(3, 9, 3), [tree('s-1', 120, 8)]]) {
      const out = layoutWeb(web, { dense: true })
      expect(denseFitZoom(out)).toBeCloseTo(fitZoom(out), 9)
    }
  })

  it('is unbounded for no layouts: nothing to frame limits no zoom (not -0)', () => {
    expect(denseFitZoom([])).toBe(Infinity)
  })

  it('names the view a fit frames into: the pane less the fit padding', () => {
    // Wide content is limited by the view's width, tall content by its height.
    const wide = { x: 0, y: 0, width: 10_000, height: 10 }
    const tall = { x: 0, y: 0, width: 10, height: 10_000 }
    for (const [box, side] of [
      [wide, DENSE_FIT_VIEW_PX.width / wide.width],
      [tall, DENSE_FIT_VIEW_PX.height / tall.height],
    ] as const) {
      const zoom = getViewportForBounds(
        box,
        PANE.width,
        PANE.height,
        0,
        MAX_ZOOM,
        FIT_FRAME_PADDING,
      ).zoom
      expect(zoom).toBeCloseTo(side, 12)
    }
  })
})

describe.each([
  ['10 islands x 12 agents, branch 3', islands(10, 12, 3)],
  ['12 islands x 10 agents, branch 3', islands(12, 10, 3)],
  ['10 islands x 12 agents, branch 8', islands(10, 12, 8)],
  ['12 islands x 10 agents, branch 8', islands(12, 10, 8)],
])('a dense web of %s, fitted on the Edge agent pane', (_name, web) => {
  const out = layoutWeb(web, { dense: true })

  it('wraps into more than one row and fits at or above MIN_DENSE_FIT_ZOOM', () => {
    expect(rowsOf(out).length).toBeGreaterThan(1)
    expect(fitZoom(out)).toBeGreaterThanOrEqual(MIN_DENSE_FIT_ZOOM)
  })
})

/** The most agents a family web holds: the 120 of the floor fixtures in layout.dense.test.ts. */
const FAMILY_MAX_AGENTS = 120

// Near-variants of the pinned webs: the floor is a property of the packing, not of two fixtures.
const FAMILY: [string, Island[]][] = [9, 10, 11, 12].flatMap((count) =>
  [8, 9, 10, 11, 12]
    .filter((n) => count * n <= FAMILY_MAX_AGENTS)
    .flatMap((n) =>
      [2, 3, 5, 8].map((branch): [string, Island[]] => [
        `${count} x ${n} at branch ${branch}`,
        islands(count, n, branch),
      ]),
    ),
)

describe('dense island rows over a family of many-island webs', () => {
  const laid = FAMILY.map(([name, web]) => [name, layoutWeb(web, { dense: true })] as const)

  it('fits every web at or above MIN_DENSE_FIT_ZOOM', () => {
    const below = laid
      .filter(([, out]) => fitZoom(out) < MIN_DENSE_FIT_ZOOM)
      .map(([name, out]) => `${name}: ${fitZoom(out).toFixed(3)}`)
    expect(below).toEqual([])
  })

  it('never fits lower than the same islands in one row', () => {
    for (const [, out] of laid) {
      expect(fitZoom(out)).toBeGreaterThanOrEqual(oneRowFitZoom(out, DENSE_ISLAND_GAP_PX) - EPS)
    }
  })

  it('keeps every two islands at least DENSE_ISLAND_GAP_PX apart on one axis', () => {
    for (const [, out] of laid) expectNoClash(out, DENSE_ISLAND_GAP_PX)
  })

  it('fills rows in reading order, a gap apart, each row top-aligned', () => {
    for (const [, out] of laid) {
      const rows = rowsOf(out)
      expect(rows.flat().map((l) => l.sessionId)).toEqual(out.map((l) => l.sessionId))
      rows.forEach((row, r) => {
        const first = row[0] as IslandLayout
        expect(first.bounds.x).toBeCloseTo(0, 6)
        row.slice(1).forEach((l, i) => {
          expect(l.bounds.x - right((row[i] as IslandLayout).bounds)).toBeCloseTo(
            DENSE_ISLAND_GAP_PX,
            6,
          )
        })
        if (r === 0) return
        const above = Math.max(...(rows[r - 1] as IslandLayout[]).map((l) => bottom(l.bounds)))
        expect(first.bounds.y - above).toBeCloseTo(DENSE_ISLAND_GAP_PX, 6)
      })
    }
  })
})

describe.each([
  ['3 islands x 9', islands(3, 9, 3)],
  ['5 islands x 6', islands(5, 6, 3)],
  ['three islands of 40 at branch 3', islands(3, 40, 3)],
])('a dense web of %s, which fits at or above the floor in one row', (_name, web) => {
  it('stays in one row, a gap apart', () => {
    const out = layoutWeb(web, { dense: true })
    expect(fitZoom(out)).toBeGreaterThanOrEqual(MIN_DENSE_FIT_ZOOM)
    expect(rowsOf(out)).toHaveLength(1)
    out.slice(1).forEach((l, i) => {
      expect(l.bounds.x - right((out[i] as IslandLayout).bounds)).toBeCloseTo(
        DENSE_ISLAND_GAP_PX,
        6,
      )
    })
  })
})

describe('six dense islands of 20, which only just fit in one row', () => {
  it.each([3, 8])('wrap where that fits larger, at branch %i', (branch) => {
    const out = layoutWeb(islands(6, 20, branch), { dense: true })
    expect(rowsOf(out)).toHaveLength(2)
    expect(fitZoom(out)).toBeGreaterThan(0.363)
  })
})

describe('the normal look never wraps', () => {
  it('keeps twelve islands in one row, ISLAND_GAP_PX apart, level', () => {
    const web = islands(12, 2, 3)
    const out = layoutWeb(web)
    out.slice(1).forEach((l, i) => {
      expect(l.bounds.x - right((out[i] as IslandLayout).bounds)).toBeCloseTo(ISLAND_GAP_PX, 6)
    })
    // The sessions are alike, so a row that moves none up or down leaves them level.
    for (const { bounds } of out) expect(bounds.y).toBe(out[0]?.bounds.y)
  })
})

describe('the normal look, sessions of unlike sizes', () => {
  // A new session settles around its root on the row's line, y = 0; the row only slides it
  // sideways. Unlike sizes reach unlike heights above that line, so their tops are not level.
  const web = [tree('s-1', 2, 3), tree('s-2', 9, 3), tree('s-3', 30, 3)]
  const first = layoutWeb(web)
  const rootY = (out: readonly IslandLayout[], sessionId: string): number | undefined =>
    byId(out, sessionId).positions.get(nodeKey(sessionId, 1))?.y

  it('puts every new root on one line, not every top', () => {
    for (const { sessionId } of web) expect(rootY(first, sessionId), sessionId).toBe(0)
    expect(new Set(first.map((l) => l.bounds.y)).size).toBe(web.length)
  })

  it('moves no survivor up or down as one grows and another arrives, rooted on the line', () => {
    const out = layoutWeb([tree('s-1', 14, 3), ...web.slice(1), tree('n', 6, 3)], {
      previous: positions(first),
    })
    const after = positions(out)
    for (const [key, point] of positions(first)) expect(after.get(key)?.y, key).toBe(point.y)
    expect(rootY(out, 'n')).toBe(0)
  })
})

describe('wrapped dense islands keep their places as islands come and go', () => {
  const web = islands(12, 10, 3)
  const first = layoutWeb(web, { dense: true })
  const previous = positions(first)

  const expectKept = (out: readonly IslandLayout[], ids: readonly string[]): void => {
    for (const id of ids) {
      const before = byId(first, id)
      const after = byId(out, id)
      // Bounds are re-measured from the pinned points, so they carry float noise; points don't.
      for (const side of ['x', 'y', 'width', 'height'] as const) {
        expect(after.bounds[side]).toBeCloseTo(before.bounds[side], 6)
      }
      expect([...after.positions]).toEqual([...before.positions])
    }
  }
  const ids = web.map((i) => i.sessionId)

  it('an unchanged refetch moves nothing', () => {
    expectKept(layoutWeb(web, { dense: true, previous }), ids)
  })

  it('an island that goes moves no other', () => {
    const out = layoutWeb(
      web.filter((i) => i.sessionId !== 's-5'),
      { dense: true, previous },
    )
    expectKept(
      out,
      ids.filter((id) => id !== 's-5'),
    )
  })

  it('an island that comes moves none and keeps the gap to every island', () => {
    const out = layoutWeb([...web, tree('n', 10, 3)], { dense: true, previous })
    expectKept(out, ids)
    expectNoClash(out, DENSE_ISLAND_GAP_PX)
  })

  it("a new island takes a gone island's place when it fits there", () => {
    const out = layoutWeb(
      web.map((i) => (i.sessionId === 's-2' ? tree('n', 10, 3) : i)),
      { dense: true, previous },
    )
    const gone = byId(first, 's-2').bounds
    const taken = byId(out, 'n').bounds
    expect(taken.x).toBeCloseTo(gone.x, 6)
    expect(taken.y).toBeCloseTo(gone.y, 6)
    expectKept(
      out,
      ids.filter((id) => id !== 's-2'),
    )
  })

  it('a shrunk island moves no other', () => {
    const out = layoutWeb(
      web.map((i) => (i.sessionId === 's-1' ? tree('s-1', 4, 3) : i)),
      { dense: true, previous },
    )
    expectKept(
      out,
      ids.filter((id) => id !== 's-1'),
    )
  })

  it('a grown island pushes its neighbours only right or down, whole, and keeps every gap', () => {
    const grown = web.map((i) => (i.sessionId === 's-1' ? tree('s-1', 40, 3) : i))
    const out = layoutWeb(grown, { dense: true, previous })
    expectNoClash(out, DENSE_ISLAND_GAP_PX)
    for (const id of ids.slice(1)) {
      const before = byId(first, id)
      const after = byId(out, id)
      const dx = after.bounds.x - before.bounds.x
      const dy = after.bounds.y - before.bounds.y
      expect(dx).toBeGreaterThanOrEqual(-EPS)
      expect(dy).toBeGreaterThanOrEqual(-EPS)
      for (const [k, p] of before.positions) {
        expect(after.positions.get(k)?.x).toBeCloseTo(p.x + dx, 6)
        expect(after.positions.get(k)?.y).toBeCloseTo(p.y + dy, 6)
      }
    }
    // Someone had to make room.
    expect(ids.slice(1).some((id) => byId(out, id).bounds.x !== byId(first, id).bounds.x)).toBe(
      true,
    )
  })
})
