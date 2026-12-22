import { describe, expect, it } from 'vitest'
import type { AgentState, GraphAgent, Island } from '../types'
import {
  BLOCKED_TAG,
  DEFAULT_NODE_PX,
  DENSE_HUB_LABEL_MAX_PX,
  DENSE_MIN_NODE_PX,
  DENSE_NODE_COUNT,
  DENSE_ROOT_LABEL_MAX_PX,
  HALO_SCREEN_PX,
  HUB_CHILD_COUNT,
  LABEL_FONT_PX,
  LABEL_GAP_PX,
  MIN_TAP_PX,
  NEEDS_YOU_TAG,
  ROOT_NODE_PX,
  TAP_SLOP_PX,
  agentLabel,
  childCounts,
  denseLabelGapPx,
  denseLabelLineMaxPx,
  denseLabelRoom,
  haloReachPx,
  haloWidthPx,
  isDense,
  isRootOrHub,
  isTapJitter,
  isTappable,
  labelTextPx,
  nodeKey,
  nodeSizePx,
  webCounts,
} from './rules'

const agent = (
  id: number,
  depth = 0,
  state: AgentState = 'working',
  parent: number | null = null,
): GraphAgent => ({
  id,
  parent,
  kind: depth === 0 ? 'orchestrator' : 'subagent',
  role: 'implementer',
  chargeKey: 'demo#1',
  name: null,
  state,
  costUsd: null,
  contextPct: null,
  depth,
  focus: null,
})

const island = (
  sessionId: string,
  agents: GraphAgent[],
  edges: [number, number][] = [],
): Island => ({
  sessionId,
  startedAtMs: null,
  sessionCostUsd: null,
  agents,
  edges: edges.map(([parent, child]) => ({ parent, child, kind: 'spawn' })),
})

describe('isDense', () => {
  it('is false at exactly the threshold and true one above', () => {
    expect(isDense(DENSE_NODE_COUNT)).toBe(false)
    expect(isDense(DENSE_NODE_COUNT + 1)).toBe(true)
    expect(isDense(0)).toBe(false)
  })
})

describe('childCounts', () => {
  it('counts children per parent, with 0 for childless agents', () => {
    const isl = island(
      's-1',
      [agent(1), agent(2, 1), agent(3, 1), agent(4, 2)],
      [
        [1, 2],
        [1, 3],
        [2, 4],
      ],
    )
    const counts = childCounts(isl)
    expect(counts.get(1)).toBe(2)
    expect(counts.get(2)).toBe(1)
    expect(counts.get(3)).toBe(0)
    expect(counts.get(4)).toBe(0)
    expect(counts.size).toBe(4)
  })

  it('ignores edges naming an id that is not in the island', () => {
    const isl = island(
      's-1',
      [agent(1), agent(2, 1)],
      [
        [1, 2],
        [99, 2],
        [1, 98],
      ],
    )
    const counts = childCounts(isl)
    expect(counts.has(99)).toBe(false)
    expect(counts.get(1)).toBe(1)
    expect(counts.size).toBe(2)
  })

  it('is empty for an island without agents', () => {
    expect(childCounts(island('s-1', [])).size).toBe(0)
  })
})

describe('isTappable', () => {
  it('a pointer within TAP_SLOP_PX of where it began is jitter, at or past it is a pan, in any direction', () => {
    expect(TAP_SLOP_PX).toBe(8)
    const from = { x: 100, y: 100 }
    expect(isTapJitter(from, from)).toBe(true)
    expect(isTapJitter(from, { x: 102, y: 99 })).toBe(true)
    expect(isTapJitter(from, { x: 100 - (TAP_SLOP_PX - 1), y: 100 })).toBe(true)
    expect(isTapJitter(from, { x: 100, y: 100 + TAP_SLOP_PX })).toBe(false)
    expect(isTapJitter(from, { x: 100 + 6, y: 100 + 6 })).toBe(false)
  })

  it('is true when size times zoom reaches MIN_TAP_PX, false below', () => {
    expect(MIN_TAP_PX).toBe(96)
    expect(isTappable(MIN_TAP_PX, 1)).toBe(true)
    expect(isTappable(MIN_TAP_PX / 2, 2)).toBe(true)
    expect(isTappable(MIN_TAP_PX, 0.99)).toBe(false)
    expect(isTappable(MIN_TAP_PX - 1, 1)).toBe(false)
  })
})

describe('haloWidthPx', () => {
  it.each([0.1, 0.25, 1 / 3, 1, 2, 2.4])(
    'keeps the needs-you halo HALO_SCREEN_PX wide on screen at zoom %f',
    (zoom) => {
      expect(haloWidthPx(zoom) * zoom).toBeCloseTo(HALO_SCREEN_PX, 9)
    },
  )

  it.each([0.1, 1 / 3, 1, 2.4])(
    'reaches twice its width past the disc at zoom %f: its ring and the gap inside it (ui 0.51)',
    (zoom) => {
      expect(haloReachPx(zoom)).toBeCloseTo(2 * haloWidthPx(zoom), 9)
    },
  )

  it.each([0.1, 1 / 3, 1, 2.4])(
    'leaves a needs-you label LABEL_GAP_PX clear of the halo at zoom %f',
    (zoom) => {
      const gap = denseLabelGapPx(haloWidthPx(zoom))
      expect(gap - haloReachPx(zoom)).toBeCloseTo(LABEL_GAP_PX, 9)
    },
  )

  it('leaves a label with no halo LABEL_GAP_PX under its disc', () => {
    expect(denseLabelGapPx(undefined)).toBe(LABEL_GAP_PX)
  })
})

/**
 * Every printable ASCII glyph's advance, em, at weight 600: the widest of Inter SemiBold, DejaVu
 * Sans Bold, Liberation Sans Bold, FreeSans Bold and Carlito Bold, read off Chromium's canvas
 * `measureText` (2026-12) and rounded up. Measured, so independent of the estimator's tiers.
 */
const ASCII =
  ' !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~'
const MEASURED_EM = [
  0.349, 0.457, 0.523, 0.838, 0.696, 1.005, 0.873, 0.326, 0.458, 0.458, 0.54, 0.838, 0.38, 0.466,
  0.38, 0.43, 0.696, 0.696, 0.696, 0.696, 0.696, 0.696, 0.696, 0.696, 0.696, 0.696, 0.4, 0.4, 0.838,
  0.838, 0.838, 0.611, 1, 0.774, 0.763, 0.737, 0.831, 0.684, 0.684, 0.821, 0.837, 0.373, 0.58,
  0.775, 0.638, 0.996, 0.837, 0.851, 0.733, 0.851, 0.771, 0.721, 0.683, 0.813, 0.774, 1.104, 0.771,
  0.725, 0.726, 0.458, 0.43, 0.458, 0.838, 0.557, 0.5, 0.675, 0.716, 0.593, 0.716, 0.679, 0.436,
  0.716, 0.712, 0.343, 0.343, 0.666, 0.343, 1.042, 0.712, 0.688, 0.716, 0.716, 0.494, 0.596, 0.479,
  0.712, 0.652, 0.924, 0.646, 0.652, 0.583, 0.712, 0.476, 0.712, 0.838,
]

describe('labelTextPx', () => {
  it("bounds Geist's slash, measured 0.508em", () => {
    expect(labelTextPx('/')).toBeGreaterThanOrEqual(0.508 * LABEL_FONT_PX)
  })

  it('bounds every printable ASCII glyph as measured in five sans fonts at 18px', () => {
    expect(MEASURED_EM).toHaveLength(ASCII.length)
    ;[...ASCII].forEach((c, i) => {
      expect(labelTextPx(c), c).toBeGreaterThanOrEqual((MEASURED_EM[i] as number) * LABEL_FONT_PX)
    })
  })

  it.each([
    // The widest of the five fonts' whole-word widths at 18px, measured as above.
    ['needs you', 104.01],
    ['blocked', 78.68],
    ['worker', 70.45],
    ['director', 80.66],
    ['implementer', 129.66],
    ['orchestrator', 127.13],
  ])('is no narrower than %j as drawn (%f px)', (text, measured) => {
    expect(labelTextPx(text)).toBeGreaterThanOrEqual(measured)
  })

  it.each([
    ['', 0],
    ['il', 18],
    ['ab', 27],
    ['Wm', 40.5],
    ['worker', 78.75],
    ['needs you', 117],
    ['blocked', 90],
    ['日本', 54],
  ])('sums per-character bounds: %j is %f px', (text, px) => {
    expect(labelTextPx(text)).toBeCloseTo(px, 9)
  })
})

describe('agentLabel', () => {
  it('is the role, else the name, else the kind', () => {
    const base = agent(1)
    expect(agentLabel({ ...base, role: 'r', name: 'n' })).toBe('r')
    expect(agentLabel({ ...base, role: null, name: 'n' })).toBe('n')
    expect(agentLabel({ ...base, role: null, name: null })).toBe('orchestrator')
  })
})

describe('denseLabelRoom', () => {
  const LONG = 'a_synthetic_name_far_longer_than_any_label_may_draw_on_screen'

  it.each([
    // [name, depth, tag, width, below], flow px, worked by hand: a root is sized at zoom 1/3
    // (scale 8/3), a hub at natural size. The tag's line and the halo's reach are always kept,
    // so the width is the wider of name and tag, and below is the same for every name.
    ['worker', 0, NEEDS_YOU_TAG, 288, 160],
    ['ab', 0, NEEDS_YOU_TAG, 288, 160],
    ['ab', 0, BLOCKED_TAG, 240, 160],
    ['worker', 1, NEEDS_YOU_TAG, 117, 62.5],
    ['worker', 2, BLOCKED_TAG, 90, 62.5],
    ['lead', 1, BLOCKED_TAG, 90, 62.5],
    ['abcdefghijk', 1, NEEDS_YOU_TAG, 135, 62.5],
    [LONG, 0, BLOCKED_TAG, 288, 160],
    [LONG, 1, BLOCKED_TAG, 160, 62.5],
  ] as const)('%s at depth %i with tag %s: %f wide, %f below', (name, depth, tag, width, below) => {
    const room = denseLabelRoom(name, depth, tag)
    expect(room.width).toBeCloseTo(width, 9)
    expect(room.below).toBeCloseTo(below, 9)
  })

  it('never exceeds the cap', () => {
    expect(denseLabelRoom(LONG, 0, NEEDS_YOU_TAG).width).toBe(DENSE_ROOT_LABEL_MAX_PX)
    expect(denseLabelRoom(LONG, 3, NEEDS_YOU_TAG).width).toBe(DENSE_HUB_LABEL_MAX_PX)
  })
})

describe('denseLabelLineMaxPx', () => {
  it.each([
    // [room width, depth, scale, unscaled max-width]: from the floor in (scale up to 8/3 for a
    // root, 1 for a hub) the line draws exactly as wide as its room.
    [210, 0, 1, 210],
    [288, 0, 1, 288],
    [288, 0, 2, 144],
    [117, 1, 1, 117],
    [210, 0, 8 / 3, 78.75],
    [288, 0, 8 / 3, 108],
    // Below the fit floor a root's label grows past its room, never past the root cap.
    [210, 0, 4, 72],
  ])('room %f at depth %i, scale %f: %f', (room, depth, scale, max) => {
    expect(denseLabelLineMaxPx(room, depth, scale)).toBeCloseTo(max, 9)
  })
})

describe('nodeSizePx', () => {
  it('normal look: root is ROOT_NODE_PX, every other depth DEFAULT_NODE_PX', () => {
    expect(ROOT_NODE_PX).toBe(120)
    expect(DEFAULT_NODE_PX).toBe(96)
    expect(nodeSizePx(0, false)).toBe(ROOT_NODE_PX)
    for (const d of [1, 2, 3, 4, 7]) expect(nodeSizePx(d, false)).toBe(DEFAULT_NODE_PX)
  })

  it('dense look: non-increasing, root larger than depth 3, floored, below default', () => {
    let prev = Infinity
    for (let d = 0; d <= 10; d++) {
      const size = nodeSizePx(d, true)
      expect(size).toBeLessThanOrEqual(prev)
      expect(size).toBeGreaterThanOrEqual(DENSE_MIN_NODE_PX)
      expect(size).toBeLessThan(DEFAULT_NODE_PX)
      prev = size
    }
    expect(nodeSizePx(0, true)).toBeGreaterThan(nodeSizePx(3, true))
  })
})

describe('isRootOrHub', () => {
  it('is a root at any child count, or a node with at least HUB_CHILD_COUNT children', () => {
    expect(isRootOrHub(0, 0)).toBe(true)
    expect(isRootOrHub(2, HUB_CHILD_COUNT)).toBe(true)
    expect(isRootOrHub(2, HUB_CHILD_COUNT - 1)).toBe(false)
  })
})

describe('webCounts', () => {
  it('totals agents, working, done and max depth across islands', () => {
    const counts = webCounts([
      island('s-1', [agent(1, 0, 'working'), agent(2, 1, 'done'), agent(3, 2, 'needs_you')]),
      island('s-2', [agent(1, 0, 'idle'), agent(2, 4, 'working'), agent(3, 1, 'done')]),
    ])
    expect(counts).toEqual({ total: 6, working: 2, finished: 2, depth: 4 })
  })

  it('is all zero for no islands or empty islands', () => {
    const zero = { total: 0, working: 0, finished: 0, depth: 0 }
    expect(webCounts([])).toEqual(zero)
    expect(webCounts([island('s-1', [])])).toEqual(zero)
  })
})

describe('nodeKey', () => {
  it('is unique across islands that reuse an agent id, and stable', () => {
    expect(nodeKey('s-1', 1)).not.toBe(nodeKey('s-2', 1))
    expect(nodeKey('s-1', 1)).not.toBe(nodeKey('s-1', 2))
    expect(nodeKey('s-1', 1)).toBe(nodeKey('s-1', 1))
  })

  it('does not collide when the join could be ambiguous', () => {
    expect(nodeKey('s-1', 12)).not.toBe(nodeKey('s-11', 2))
  })
})
