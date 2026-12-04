// edge-deck#46 follow-up: islands that arrive one by one across the dense threshold, and one that
// arrives after the web already wrapped. Fits come from the cluster targets the web hands React
// Flow, framed by React Flow's own fit maths (`getViewportForBounds`) on the Edge's Agents pane.
import { render } from '@testing-library/react'
import { getViewportForBounds } from '@xyflow/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flowProps, resetFlow } from '../../../tests/xyflow-mock'
import type { GraphAgent, Island } from '../types'
import { AgentWeb, FIT_FRAME_PADDING, MAX_ZOOM, MIN_ZOOM } from './AgentWeb'
import { DENSE_NODE_COUNT, MIN_DENSE_FIT_ZOOM } from './rules'

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  ...(await import('../../../tests/xyflow-mock')),
}))

vi.mock('../../api', () => ({ focusTerminal: vi.fn() }))

/** The Agents panel's canvas on the 2560x720 Edge (derived in layout.dense.test.ts). */
const PANE = { width: 1130, height: 534 }

const island = (sessionId: string, count: number): Island => {
  const agents: GraphAgent[] = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    parent: i === 0 ? null : 1,
    kind: i === 0 ? 'orchestrator' : 'subagent',
    role: 'worker',
    chargeKey: null,
    name: null,
    state: 'working',
    costUsd: null,
    contextPct: null,
    depth: i === 0 ? 0 : 1,
    focus: null,
  }))
  return {
    sessionId,
    startedAtMs: null,
    sessionCostUsd: null,
    agents,
    edges: agents.slice(1).map((a) => ({ parent: 1, child: a.id, kind: 'spawn' })),
  }
}

const webOf = (count: number, agents: number): Island[] =>
  Array.from({ length: count }, (_, i) => island(`s-${i + 1}`, agents))

/** The zoom a whole-web fit lands on: what `fitView` frames (every cluster target), in PANE. */
const fitZoom = (): number => {
  const boxes = (flowProps().nodes ?? [])
    .filter((n) => n.type === 'cluster')
    .map((n) => {
      const width = n.width as number
      const height = n.height as number
      return { x: n.position.x - width / 2, y: n.position.y - height / 2, width, height }
    })
  const x = Math.min(...boxes.map((b) => b.x))
  const y = Math.min(...boxes.map((b) => b.y))
  const right = Math.max(...boxes.map((b) => b.x + b.width))
  const bottom = Math.max(...boxes.map((b) => b.y + b.height))
  return getViewportForBounds(
    { x, y, width: right - x, height: bottom - y },
    PANE.width,
    PANE.height,
    MIN_ZOOM,
    MAX_ZOOM,
    FIT_FRAME_PADDING,
  ).zoom
}

/** The top of every cluster target, one per distinct row. */
const rowTops = (): number[] => [
  ...new Set(
    (flowProps().nodes ?? [])
      .filter((n) => n.type === 'cluster')
      .map((n) => Math.round(n.position.y - (n.height as number) / 2)),
  ),
]

beforeEach(resetFlow)

describe('a web that grows across DENSE_NODE_COUNT one island at a time', () => {
  it('fits at or above MIN_DENSE_FIT_ZOOM once 10 islands of 12 agents have arrived', () => {
    expect(12 * 2).toBeLessThanOrEqual(DENSE_NODE_COUNT)
    expect(12 * 3).toBeGreaterThan(DENSE_NODE_COUNT)
    const web = webOf(10, 12)
    const { rerender } = render(<AgentWeb islands={web.slice(0, 1)} />)
    for (let n = 2; n <= web.length; n++) rerender(<AgentWeb islands={web.slice(0, n)} />)
    expect(fitZoom()).toBeGreaterThanOrEqual(MIN_DENSE_FIT_ZOOM)
  })
})

describe('a dense web that is already one row', () => {
  it('wraps into rows when one more island drops the fit below the floor', () => {
    const web = webOf(10, 12)
    const { rerender } = render(<AgentWeb islands={web.slice(0, 5)} />)
    expect(rowTops()).toHaveLength(1)
    for (let n = 6; n <= web.length; n++) rerender(<AgentWeb islands={web.slice(0, n)} />)
    expect(rowTops().length).toBeGreaterThan(1)
    expect(fitZoom()).toBeGreaterThanOrEqual(MIN_DENSE_FIT_ZOOM)
  })
})
