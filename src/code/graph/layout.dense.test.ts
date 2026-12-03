// edge-deck#14: a fitted dense web stays readable on the Edge's agent pane.
//
// Every number here comes from the pure layout and React Flow's own fit maths
// (`getViewportForBounds`, what `fitView` runs), never from happy-dom, which lays nothing out.
import { getViewportForBounds } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import type { GraphAgent, Island } from '../types'
import { CLUSTER_PAD_PX, FIT_FRAME_PADDING, MAX_ZOOM, MIN_ZOOM } from './AgentWeb'
import {
  CHARGE_STRENGTH,
  COLLIDE_GAP_PX,
  DENSE_COLLIDE_GAP_PX,
  DENSE_ISLAND_GAP_PX,
  DENSE_LABEL_BELOW_PX,
  ISLAND_GAP_PX,
  LINK_DISTANCE_PX,
  layoutWeb,
} from './layout'
import type { IslandLayout } from './layout'
import {
  DENSE_MIN_NODE_PX,
  LABEL_FONT_PX,
  LABEL_GAP_PX,
  LABEL_LINE_HEIGHT,
  MIN_DENSE_FIT_ZOOM,
  MIN_LABEL_SCREEN_PX,
  labelScale,
  nodeKey,
  nodeSizePx,
} from './rules'

/**
 * The Agents panel's canvas on the 2560x720 Edge, derived from the Code setup's classes:
 * width 2560 - 112 (Rail `w-28`) - 2 x 16 (setup `p-4`) - 580 (Needs you) - 640 (GitHub)
 * - 2 x 16 (`gap-4`) - 2 x 1 (Panel border) - 2 x 16 (Panel `p-4`) = 1130;
 * height 720 - 2 x 16 (setup `p-4`) - 56 (Header `h-14`) - 16 (`gap-4`) - 2 x 1 (Panel border)
 * - 2 x 16 (Panel `p-4`) - 32 (title row `h-8`) - 16 (Panel `gap-4`) = 534.
 * #3's live QA measured the same 1130x534.
 */
const PANE = { width: 1130, height: 534 }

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

const right = (l: IslandLayout): number => l.bounds.x + l.bounds.width
const bottom = (l: IslandLayout): number => l.bounds.y + l.bounds.height

/** The zoom a whole-web fit lands on: what `fitView` frames (every cluster target), in PANE. */
const fitZoom = (layouts: readonly IslandLayout[]): number => {
  const x = Math.min(...layouts.map((l) => l.bounds.x)) - CLUSTER_PAD_PX
  const y = Math.min(...layouts.map((l) => l.bounds.y)) - CLUSTER_PAD_PX
  const width = Math.max(...layouts.map(right)) + CLUSTER_PAD_PX - x
  const height = Math.max(...layouts.map(bottom)) + CLUSTER_PAD_PX - y
  return getViewportForBounds(
    { x, y, width, height },
    PANE.width,
    PANE.height,
    MIN_ZOOM,
    MAX_ZOOM,
    FIT_FRAME_PADDING,
  ).zoom
}

describe('MIN_DENSE_FIT_ZOOM', () => {
  it("draws the smallest dense disc no smaller than the smallest label's text", () => {
    expect(DENSE_MIN_NODE_PX * MIN_DENSE_FIT_ZOOM).toBeGreaterThanOrEqual(MIN_LABEL_SCREEN_PX)
  })
})

describe.each([
  ['one island of 120 agents at branch 8', [tree('s-1', 120, 8)]],
  ['six islands of 20 agents at branch 3', islands(6, 20, 3)],
  ['six islands of 20 agents at branch 8', islands(6, 20, 8)],
])('a dense web of %s, fitted on the Edge agent pane', (_name, web) => {
  it('fits at or above MIN_DENSE_FIT_ZOOM', () => {
    expect(fitZoom(layoutWeb(web, { dense: true }))).toBeGreaterThanOrEqual(MIN_DENSE_FIT_ZOOM)
  })
})

describe('dense island gap', () => {
  const web = islands(3, 6, 3)

  it('is smaller than the normal gap but keeps neighbouring cluster targets apart', () => {
    expect(DENSE_ISLAND_GAP_PX).toBeLessThan(ISLAND_GAP_PX)
    expect(DENSE_ISLAND_GAP_PX).toBeGreaterThan(2 * CLUSTER_PAD_PX)
  })

  it('spaces new dense islands exactly DENSE_ISLAND_GAP_PX apart', () => {
    const out = layoutWeb(web, { dense: true })
    for (let i = 1; i < out.length; i++) {
      const [prev, next] = [out[i - 1], out[i]]
      if (!prev || !next) throw new Error(`no island at ${i}`)
      expect(next.bounds.x - right(prev)).toBeCloseTo(DENSE_ISLAND_GAP_PX, 6)
    }
  })

  it('leaves the normal look spacing new islands exactly ISLAND_GAP_PX apart', () => {
    const out = layoutWeb(web)
    for (let i = 1; i < out.length; i++) {
      const [prev, next] = [out[i - 1], out[i]]
      if (!prev || !next) throw new Error(`no island at ${i}`)
      expect(next.bounds.x - right(prev)).toBeCloseTo(ISLAND_GAP_PX, 6)
    }
  })
})

describe('the normal look is untouched by the dense tuning', () => {
  it('keeps its own gap, collide gap, link length and charge', () => {
    expect(ISLAND_GAP_PX).toBe(160)
    expect(COLLIDE_GAP_PX).toBe(24)
    expect(LINK_DISTANCE_PX).toBe(60 + 48 + 48)
    expect(CHARGE_STRENGTH).toBe(-400)
    expect(DENSE_COLLIDE_GAP_PX).toBeGreaterThan(0)
    expect(DENSE_COLLIDE_GAP_PX).toBeLessThan(COLLIDE_GAP_PX)
  })
})

describe('dense label footprint in island bounds', () => {
  it("is the label's height below its disc at the floor zoom, its tallest at any fit", () => {
    const lineHeight = LABEL_FONT_PX * LABEL_LINE_HEIGHT
    expect(DENSE_LABEL_BELOW_PX).toBeCloseTo(
      LABEL_GAP_PX + lineHeight * labelScale(MIN_DENSE_FIT_ZOOM),
      6,
    )
  })

  it("reaches below a lone root's disc by the label footprint", () => {
    const [out] = layoutWeb([tree('s-1', 1, 3)], { dense: true })
    if (!out) throw new Error('no layout')
    const p = out.positions.get(nodeKey('s-1', 1))
    if (!p) throw new Error('no root position')
    expect(bottom(out)).toBeCloseTo(p.y + nodeSizePx(0, true) / 2 + DENSE_LABEL_BELOW_PX, 6)
  })

  it('holds every root and hub label inside its island in a bushy dense web', () => {
    const island = tree('s-1', 120, 8)
    const [out] = layoutWeb([island], { dense: true })
    if (!out) throw new Error('no layout')
    const children = new Map<number, number>()
    for (const e of island.edges) children.set(e.parent, (children.get(e.parent) ?? 0) + 1)
    const labelled = island.agents.filter((a) => a.depth === 0 || (children.get(a.id) ?? 0) >= 3)
    expect(labelled.length).toBeGreaterThan(1)
    for (const a of labelled) {
      const p = out.positions.get(nodeKey('s-1', a.id))
      if (!p) throw new Error(`no position for ${a.id}`)
      const labelBottom = p.y + nodeSizePx(a.depth, true) / 2 + DENSE_LABEL_BELOW_PX
      expect(labelBottom).toBeLessThanOrEqual(bottom(out) + 1e-6)
    }
  })

  it('leaves an unlabelled leaf out: a lone leaf-only bound is its disc', () => {
    // Agent 2 has no children and is not a root, so only its disc counts.
    const island: Island = {
      sessionId: 's-1',
      startedAtMs: null,
      sessionCostUsd: null,
      agents: [agent(2, 3, null)],
      edges: [],
    }
    const [out] = layoutWeb([island], { dense: true })
    if (!out) throw new Error('no layout')
    expect(out.bounds.height).toBeCloseTo(nodeSizePx(3, true), 6)
  })
})
