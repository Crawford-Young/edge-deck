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
  ISLAND_GAP_PX,
  LINK_DISTANCE_PX,
  layoutKey,
  layoutWeb,
} from './layout'
import type { IslandLayout, Point } from './layout'
import {
  BLOCKED_TAG,
  DENSE_ALL_LABELS_ZOOM,
  DENSE_MIN_NODE_PX,
  HUB_CHILD_COUNT,
  LABEL_FONT_PX,
  LABEL_LINE_HEIGHT,
  MIN_DENSE_FIT_ZOOM,
  MIN_LABEL_SCREEN_PX,
  NEEDS_YOU_TAG,
  agentLabel,
  denseLabel,
  denseLabelGapPx,
  denseLabelLineMaxPx,
  denseLabelRoom,
  haloReachPx,
  haloWidthPx,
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

describe('a lone dense root reserves its name and its tag, waiting or not', () => {
  const lone = (role: string, state: GraphAgent['state']): Island[] => [
    {
      sessionId: 's-1',
      startedAtMs: null,
      sessionCostUsd: null,
      agents: [{ ...agent(1, 0, null), role, state }],
      edges: [],
    },
  ]
  const size = (web: Island[], tag?: string): [number, number] => {
    const [out] = layoutWeb(web, { dense: true, ...(tag === undefined ? {} : { tag }) })
    if (!out) throw new Error('no layout')
    return [out.bounds.width, out.bounds.height]
  }

  // Worked by hand, flow px. The 84px disc; at zoom 1/3 a root label draws at 8/3 scale. Its room
  // always holds the tag's line under the halo, waiting or not: the gap is 16 and two 27px lines
  // are 144 tall, 84 + 160. "needs you" (117px bound, 312 scaled) is capped at 288; "blocked"
  // (90px bound) is 240, wider than "ab" (27px bound, 72).
  it.each([
    ['worker', 'working', undefined, 288, 244],
    ['worker', 'idle', undefined, 288, 244],
    ['worker', 'needs_you', undefined, 288, 244],
    ['ab', 'working', BLOCKED_TAG, 240, 244],
    ['ab', 'needs_you', BLOCKED_TAG, 240, 244],
  ] as const)('%s, %s, tag %s: %f by %f', (role, state, tag, width, height) => {
    const [w, h] = size(lone(role, state), tag)
    expect(w).toBeCloseTo(width, 6)
    expect(h).toBeCloseTo(height, 6)
  })
})

const LONG_NAME = 'a_synthetic_name_far_longer_than_any_label_may_draw_on_screen'

describe('layoutKey', () => {
  const base = tree('s-1', 9, 3)
  const edit = (id: number, over: Partial<GraphAgent>): Island[] => [
    { ...base, agents: base.agents.map((a) => (a.id === id ? { ...a, ...over } : a)) },
  ]
  const key = (web: Island[], dense = true): string => layoutKey(web, dense)

  it("changes in the dense look when a root's or hub's rename changes its room", () => {
    // Agent 1 is the root, agent 2 a hub (children 5, 6, 7). A local root's room is already the
    // cap ("needs you" scaled), so a cloud root ("blocked", 240 for "worker") shows it.
    expect(key(edit(2, { role: LONG_NAME }))).not.toBe(key([base]))
    expect(layoutKey(edit(1, { role: LONG_NAME }), true, BLOCKED_TAG)).not.toBe(
      layoutKey([base], true, BLOCKED_TAG),
    )
  })

  it("ignores a rename that keeps the room: a short name takes the tag's width", () => {
    // "renamed" (96.75px bound) and "worker" are both narrower than "needs you" (117).
    for (const id of [1, 2]) expect(key(edit(id, { role: 'renamed' }))).toBe(key([base]))
  })

  it("ignores waiting, every other state, a leaf's name and any cost", () => {
    // Agent 9 is a leaf.
    for (const id of [1, 2]) {
      expect(key(edit(id, { state: 'needs_you' }))).toBe(key([base]))
      expect(layoutKey(edit(id, { state: 'needs_you' }), true, BLOCKED_TAG)).toBe(
        layoutKey([base], true, BLOCKED_TAG),
      )
    }
    expect(key(edit(9, { role: 'renamed', state: 'needs_you' }))).toBe(key([base]))
    expect(key(edit(1, { state: 'done', costUsd: 3 }))).toBe(key([base]))
    expect(key(edit(2, { state: 'idle', contextPct: 50 }))).toBe(key([base]))
  })

  it('sizes a root or hub by the tag its web draws', () => {
    // A hub named "abcdefgh" (103.5px bound): wider than "blocked" (90), not "needs you" (117).
    const hub = (role: string): Island[] => edit(2, { role })
    expect(key(hub('abcdefgh'))).toBe(key(hub('abcdefg')))
    expect(layoutKey(hub('abcdefgh'), true, BLOCKED_TAG)).not.toBe(
      layoutKey(hub('abcdefg'), true, BLOCKED_TAG),
    )
  })

  it('ignores names and states in the normal look, where labels take fixed room', () => {
    expect(key(edit(1, { role: 'renamed', state: 'needs_you' }), false)).toBe(key([base], false))
  })

  it('changes with membership, depth, edges or the look', () => {
    expect(key([tree('s-1', 10, 3)])).not.toBe(key([base]))
    expect(key(edit(9, { depth: 4 }))).not.toBe(key([base]))
    expect(key([{ ...base, edges: base.edges.slice(1) }])).not.toBe(key([base]))
    expect(key([base], false)).not.toBe(key([base]))
  })
})

describe('a dense root and hub that start or stop waiting', () => {
  const base = tree('s-1', 9, 3)
  // Agent 1 is the root, agent 2 a hub.
  const waiting: Island = {
    ...base,
    agents: base.agents.map((a) => (a.id <= 2 ? { ...a, state: 'needs_you' as const } : a)),
  }

  it.each([NEEDS_YOU_TAG, BLOCKED_TAG])(
    'keep the layout key and every node in place (%s)',
    (tag) => {
      expect(layoutKey([waiting], true, tag)).toBe(layoutKey([base], true, tag))
      const [before] = layoutWeb([base], { dense: true, tag })
      const [after] = layoutWeb([waiting], { dense: true, tag })
      expect(after?.bounds).toEqual(before?.bounds)
      expect([...(after?.positions ?? [])]).toEqual([...(before?.positions ?? [])])
    },
  )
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

/** Every zoom a dense label is drawn at that a whole-web fit can land on, up to the closest in. */
const LABEL_ZOOMS = [MIN_DENSE_FIT_ZOOM, 0.5, DENSE_ALL_LABELS_ZOOM, 1, 2, MAX_ZOOM]

interface Box {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/**
 * Where a node's dense label draws at `zoom`, flow px, or null when it is unnamed there: the
 * nodes' own rules (`denseLabel`, `labelScale`, `denseLabelGapPx`, `denseLabelLineMaxPx`), waiting
 * (its halo pushes the label down and "needs you" adds a line) or not.
 */
const labelBox = (
  p: Point,
  a: GraphAgent,
  hub: boolean,
  waiting: boolean,
  zoom: number,
): Box | null => {
  const { depth } = a
  const shown = denseLabel(depth, hub, waiting ? 'needs_you' : 'working', zoom)
  if (shown === 'none') return null
  const scale = depth === 0 ? labelScale(zoom) : 1
  const lines = shown === 'name-and-tag' ? 2 : 1
  const gap = denseLabelGapPx(waiting ? haloWidthPx(zoom) : undefined)
  const top = p.y + nodeSizePx(depth, true) / 2 + gap
  const room = denseLabelRoom(agentLabel(a), depth, NEEDS_YOU_TAG)
  const half = (denseLabelLineMaxPx(room.width, depth, scale) * scale) / 2
  return {
    left: p.x - half,
    right: p.x + half,
    top,
    bottom: top + lines * LABEL_FONT_PX * LABEL_LINE_HEIGHT * scale,
  }
}

/** Every disc and every label of `island`, waiting or not, at every zoom in LABEL_ZOOMS. */
const drawn = (island: Island, out: IslandLayout): Box[] => {
  const children = new Map<number, number>()
  for (const e of island.edges) children.set(e.parent, (children.get(e.parent) ?? 0) + 1)
  return island.agents.flatMap((a) => {
    const p = out.positions.get(nodeKey(island.sessionId, a.id))
    if (!p) throw new Error(`no position for ${a.id}`)
    const r = nodeSizePx(a.depth, true) / 2
    const disc = { left: p.x - r, right: p.x + r, top: p.y - r, bottom: p.y + r }
    const hub = (children.get(a.id) ?? 0) >= HUB_CHILD_COUNT
    const labels = [false, true].flatMap((waiting) =>
      LABEL_ZOOMS.flatMap((z) => labelBox(p, a, hub, waiting, z) ?? []),
    )
    return [disc, ...labels]
  })
}

/** A root with `children` leaves: a small island whose root label is wider than its discs. */
const fan = (sessionId: string, children: number): Island => tree(sessionId, children + 1, children)

/** Islands whose roots and hubs (agents 1 and 2) carry the given names and states. */
const mixed = (): Island[] => {
  const named = (island: Island, over: Record<number, Partial<GraphAgent>>): Island => ({
    ...island,
    agents: island.agents.map((a) => ({ ...a, ...over[a.id] })),
  })
  return [
    named(tree('s-1', 9, 3), {
      1: { role: LONG_NAME, state: 'needs_you' },
      2: { role: 'ab', state: 'needs_you' },
    }),
    named(tree('s-2', 7, 3), { 1: { role: 'ab' }, 2: { role: LONG_NAME, state: 'needs_you' } }),
    named(tree('s-3', 7, 3), { 1: { role: 'ab', state: 'needs_you' }, 2: { role: LONG_NAME } }),
  ]
}

describe.each([
  ['a bushy island of 120', [tree('s-1', 120, 8)]],
  ['six islands of 20 at branch 3', islands(6, 20, 3)],
  ['a root and one child', [fan('s-1', 1)]],
  ['a root with three children (a hub)', [fan('s-1', 3)]],
  ['three small islands side by side', [fan('s-1', 3), fan('s-2', 1), fan('s-3', 4)]],
  ['roots and hubs, waiting or not, long names and short', mixed()],
])('dense label footprint in the island bounds of %s', (_name, web) => {
  const out = layoutWeb(web, { dense: true })

  it("holds every root's and hub's label, a long name included, at every zoom from the fit floor", () => {
    web.forEach((island, i) => {
      const placed = out[i] as IslandLayout
      for (const box of drawn(island, placed)) {
        expect(box.left).toBeGreaterThanOrEqual(placed.bounds.x - 1e-6)
        expect(box.right).toBeLessThanOrEqual(right(placed) + 1e-6)
        expect(box.top).toBeGreaterThanOrEqual(placed.bounds.y - 1e-6)
        expect(box.bottom).toBeLessThanOrEqual(bottom(placed) + 1e-6)
      }
    })
  })

  it('reserves nothing past what is drawn, waiting or not: a hub keeps room for its natural-size label only', () => {
    web.forEach((island, i) => {
      const placed = out[i] as IslandLayout
      const boxes = drawn(island, placed)
      expect(placed.bounds.x).toBeCloseTo(Math.min(...boxes.map((b) => b.left)), 6)
      expect(right(placed)).toBeCloseTo(Math.max(...boxes.map((b) => b.right)), 6)
      expect(placed.bounds.y).toBeCloseTo(Math.min(...boxes.map((b) => b.top)), 6)
      expect(bottom(placed)).toBeCloseTo(Math.max(...boxes.map((b) => b.bottom)), 6)
    })
  })
})

describe.each([
  ['one island of 120 agents at branch 8', [tree('s-1', 120, 8)]],
  ['six islands of 20 agents at branch 3', islands(6, 20, 3)],
  ['six islands of 20 agents at branch 8', islands(6, 20, 8)],
])('the needs-you halo in a dense web of %s', (_name, web) => {
  it('never reaches a neighbouring disc at any zoom from the fit floor', () => {
    const out = layoutWeb(web, { dense: true })
    const reach = haloReachPx(MIN_DENSE_FIT_ZOOM)
    web.forEach((island, i) => {
      const discs = island.agents.map((a) => ({
        p: (out[i] as IslandLayout).positions.get(nodeKey(island.sessionId, a.id)) as Point,
        r: nodeSizePx(a.depth, true) / 2,
      }))
      discs.forEach((a, ai) => {
        for (const b of discs.slice(ai + 1)) {
          const gap = Math.hypot(a.p.x - b.p.x, a.p.y - b.p.y) - a.r - b.r
          expect(gap).toBeGreaterThan(reach)
        }
      })
    })
  })
})

describe('an unlabelled leaf', () => {
  it('adds no label room: a lone leaf-only bound is its disc', () => {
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
    expect(out.bounds.width).toBeCloseTo(nodeSizePx(3, true), 6)
  })
})

describe('dense fit floor over a perturbation family (#72)', () => {
  // The seed uses detCos/detSin, so the count is the same under JSC and V8: a change of it is a
  // change of the layout, not of the engine. The floor is a target (#63): under half of the family
  // reaches it, and this pins how much.
  it('fits 39 of the 80 bushy islands (n 100-130 by 2, branch 6-10) at or above the floor', () => {
    let fit = 0
    let total = 0
    for (let n = 100; n <= 130; n += 2) {
      for (let branch = 6; branch <= 10; branch += 1) {
        total += 1
        const zoom = fitZoom(layoutWeb([tree('s-1', n, branch)], { dense: true }))
        if (zoom >= MIN_DENSE_FIT_ZOOM) fit += 1
      }
    }
    expect(total).toBe(80)
    expect(fit).toBe(39)
  }, 120_000)
})
