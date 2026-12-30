import { NodeChangeset } from '@xyflow/react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reduceMotion } from '../../../tests/reduce-motion'
import { centerCalls, fitView, flowProps, resetFlow, setZoom } from '../../../tests/xyflow-mock'
import { focusTerminal, type FocusTarget } from '../../api'
import type { GraphAgent, Island } from '../types'
import { AgentWeb } from './AgentWeb'
import { layoutWeb } from './layout'
import { DENSE_NODE_COUNT, MIN_TAP_PX, nodeKey, nodeSizePx } from './rules'

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  ...(await import('../../../tests/xyflow-mock')),
}))

vi.mock('../../api', () => ({ focusTerminal: vi.fn() }))

vi.mock('./layout', async (importOriginal) => {
  const real = await importOriginal<typeof import('./layout')>()
  return { ...real, layoutWeb: vi.fn(real.layoutWeb) }
})

const focus = (pid: number): FocusTarget => ({
  pid,
  sessionId: `uuid-${pid}`,
  title: `t${pid}`,
  kind: 'interactive',
})

/** A root (id 1) plus `count - 1` children of the root; each has its own role and terminal. */
const island = (sessionId: string, count: number, over: Partial<GraphAgent> = {}): Island => {
  const agents: GraphAgent[] = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    parent: i === 0 ? null : 1,
    kind: i === 0 ? 'orchestrator' : 'subagent',
    role: `role-${sessionId}-${i + 1}`,
    chargeKey: i === 0 ? `repo-${sessionId}#1` : null,
    name: null,
    state: 'working',
    costUsd: null,
    contextPct: null,
    depth: i === 0 ? 0 : 1,
    focus: focus(i + 1),
    ...over,
  }))
  return {
    sessionId,
    startedAtMs: null,
    sessionCostUsd: null,
    agents,
    edges: agents.slice(1).map((a) => ({ parent: 1, child: a.id, kind: 'spawn' })),
  }
}

const withAgent = (isl: Island, id: number, over: Partial<GraphAgent>): Island => ({
  ...isl,
  agents: isl.agents.map((a) => (a.id === id ? { ...a, ...over } : a)),
})

const nodeButton = (sessionId: string, id: number): HTMLElement => {
  // The ring button carries data-size; a cluster target does not.
  const found = screen
    .getAllByRole('button', { name: new RegExp(`\\brole-${sessionId}-${id}\\b`) })
    .filter((el) => el.hasAttribute('data-size'))
  const [only] = found
  if (found.length !== 1 || !only)
    throw new Error(`expected one node button, found ${found.length}`)
  return only
}

const clusterButtons = (): HTMLElement[] =>
  screen.getAllByRole('button', { name: /^Zoom to cluster/ })

const fitIds = (call: unknown[] | undefined): string[] | undefined => {
  const options = call?.[0] as { nodes?: { id: string }[] } | undefined
  return options?.nodes?.map((n) => n.id)
}

const lastFit = (): unknown[] => {
  const call = fitView.mock.calls.at(-1)
  if (!call) throw new Error('fitView was not called')
  return call
}

const keys = (isl: Island): string[] => isl.agents.map((a) => nodeKey(isl.sessionId, a.id))

const nodeEl = (key: string): HTMLElement => screen.getByTestId(`node-${key}`)

beforeEach(() => {
  resetFlow()
  vi.mocked(layoutWeb).mockClear()
  vi.mocked(focusTerminal).mockReset()
  vi.mocked(focusTerminal).mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('AgentWeb surface', () => {
  it('renders one node per agent keyed by nodeKey and spawn edges between them', () => {
    const a = island('a', 3)
    const b = island('b', 2)
    render(<AgentWeb islands={[a, b]} />)
    const nodes = (flowProps().nodes ?? []).map((n) => n.id)
    for (const key of [...keys(a), ...keys(b)]) expect(nodes).toContain(key)
    expect(nodeEl(nodeKey('a', 2))).toBeInTheDocument()
    const edges = flowProps().edges ?? []
    expect(edges).toHaveLength(3)
    expect(edges.map((e) => [e.source, e.target])).toEqual(
      expect.arrayContaining([
        [nodeKey('a', 1), nodeKey('a', 2)],
        [nodeKey('a', 1), nodeKey('a', 3)],
        [nodeKey('b', 1), nodeKey('b', 2)],
      ]),
    )
  })

  it('strokes edges in half-strength muted foreground, read from the library token', () => {
    render(<AgentWeb islands={[island('a', 3)]} />)
    expect(flowProps().className?.split(' ')).toContain(
      '[--xy-edge-stroke:rgb(var(--muted-foreground)/0.5)]',
    )
    // Forced colours paint over a half-strength line: the system's text colour keeps it visible.
    expect(flowProps().className?.split(' ')).toContain(
      'forced-colors:[--xy-edge-stroke:CanvasText]',
    )
  })

  it('keeps edges non-focusable and non-selectable', () => {
    render(<AgentWeb islands={[island('a', 3)]} />)
    for (const e of flowProps().edges ?? []) {
      expect(e.focusable).toBe(false)
      expect(e.selectable).toBe(false)
    }
  })

  it('is not connectable, editable or deletable, but nodes drag and the view pans and zooms', () => {
    render(<AgentWeb islands={[island('a', 3)]} />)
    const p = flowProps()
    expect(p.nodesConnectable).toBe(false)
    expect(p.deleteKeyCode ?? null).toBeNull()
    expect(p.nodesDraggable).not.toBe(false)
    expect(p.panOnDrag).not.toBe(false)
    expect(p.zoomOnPinch).not.toBe(false)
    expect(p.forceColorMode).toBe('dark')
    // A press starts the pan at once, so onMoveStart sees where it began (the tap slop's origin).
    expect(p.paneDragThreshold).toBe(0)
    expect(p.fitView).toBe(true)
  })

  it('drops the flow keyboard hint and hides decorative edges from assistive tech', () => {
    render(<AgentWeb islands={[island('a', 3)]} />)
    expect(flowProps().disableKeyboardA11y).toBe(true)
    const edges = flowProps().edges ?? []
    expect(edges.length).toBeGreaterThan(0)
    for (const e of edges) expect(e.domAttributes?.['aria-hidden']).toBe(true)
  })

  it('keeps every node with a terminal a keyboard-reachable button with its accessible name', () => {
    render(<AgentWeb islands={[island('a', 3)]} />)
    for (const id of [1, 2, 3]) {
      const button = nodeButton('a', id)
      expect(button).toHaveAccessibleName(new RegExp(`role-a-${id}`))
      expect(button.tabIndex).toBeGreaterThanOrEqual(0)
      expect(button).not.toHaveAttribute('aria-hidden')
    }
  })

  it('sets no timers (no polling)', () => {
    vi.useFakeTimers()
    const first = [island('a', 3)]
    const { rerender } = render(<AgentWeb islands={first} />)
    rerender(<AgentWeb islands={[island('a', 4)]} />)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('AgentWeb look', () => {
  it('uses the normal look at the dense threshold', () => {
    render(<AgentWeb islands={[island('a', DENSE_NODE_COUNT)]} />)
    expect(nodeButton('a', 1)).toHaveAttribute('data-size', 'root')
    expect(nodeButton('a', 2)).toHaveAttribute('data-size', 'default')
    expect(vi.mocked(layoutWeb).mock.calls[0]?.[1]?.dense ?? false).toBe(false)
  })

  it('uses the dense look one past the threshold, counting across islands', () => {
    const half = Math.floor(DENSE_NODE_COUNT / 2)
    render(<AgentWeb islands={[island('a', half), island('b', DENSE_NODE_COUNT - half + 1)]} />)
    expect(nodeButton('a', 1)).toHaveAttribute('data-size', 'dense')
    expect(nodeButton('b', 2)).toHaveAttribute('data-size', 'dense')
    expect(vi.mocked(layoutWeb).mock.calls[0]?.[1]?.dense).toBe(true)
  })
})

/** Island `a` of `count` agents where agents 3 to 5 hang under agent 2, making 2 a depth-1 hub. */
const withHub = (count: number): Island => {
  const base = island('a', count)
  const under2 = new Set([3, 4, 5])
  return {
    ...base,
    agents: base.agents.map((a) => (under2.has(a.id) ? { ...a, parent: 2, depth: 2 } : a)),
    edges: base.edges.map((e) => (under2.has(e.child) ? { ...e, parent: 2 } : e)),
  }
}

const agentZ = (): Map<string, number | undefined> =>
  new Map((flowProps().nodes ?? []).filter((n) => n.type === 'agent').map((n) => [n.id, n.zIndex]))

describe('AgentWeb node stacking', () => {
  it('in the dense look draws the root above hubs, and hubs above every other agent', () => {
    render(<AgentWeb islands={[withHub(DENSE_NODE_COUNT + 1)]} />)
    const z = agentZ()
    const root = z.get(nodeKey('a', 1)) ?? 0
    const hub = z.get(nodeKey('a', 2)) ?? 0
    const rest = [...z].filter(([id]) => id !== nodeKey('a', 1) && id !== nodeKey('a', 2))
    expect(rest.length).toBe(DENSE_NODE_COUNT - 1)
    // A hub's disc must never cover the root's name.
    expect(root).toBeGreaterThan(hub)
    for (const [, other] of rest) {
      expect(hub).toBeGreaterThan(other ?? 0)
    }
  })

  it('in the normal look stacks every agent alike, also after leaving the dense look', () => {
    const { rerender } = render(<AgentWeb islands={[withHub(DENSE_NODE_COUNT + 1)]} />)
    rerender(<AgentWeb islands={[withHub(DENSE_NODE_COUNT)]} />)
    expect(new Set([...agentZ().values()].map((v) => v ?? 0))).toEqual(new Set([0]))
  })
})

describe('AgentWeb layout', () => {
  it('lays out once, and again only when islands changes, keeping dragged positions', () => {
    const a = island('a', 3)
    const { rerender } = render(<AgentWeb islands={[a]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(1)
    expect(vi.mocked(layoutWeb).mock.calls[0]?.[0]).toEqual([a])

    const dragged = new NodeChangeset([
      { id: nodeKey('a', 2), type: 'position', position: { x: 999, y: -7 }, dragging: true },
    ])
    act(() => flowProps().onNodesChange?.(dragged))
    expect(nodeEl(nodeKey('a', 2))).toHaveAttribute('data-x', '999')

    rerender(<AgentWeb islands={[a]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(1)

    const grown = island('a', 4)
    rerender(<AgentWeb islands={[grown]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(2)
    const previous = vi.mocked(layoutWeb).mock.calls[1]?.[1]?.previous
    expect(previous?.get(nodeKey('a', 2))).toEqual({ x: 999, y: -7 })
    expect(nodeEl(nodeKey('a', 2))).toHaveAttribute('data-x', '999')
    expect(nodeEl(nodeKey('a', 4))).toBeInTheDocument()
  })
})

describe('AgentWeb look flip', () => {
  const drag = () =>
    act(() =>
      flowProps().onNodesChange?.(
        new NodeChangeset([
          { id: nodeKey('a', 2), type: 'position', position: { x: 999, y: -7 }, dragging: true },
        ]),
      ),
    )
  const previousOfLast = () => vi.mocked(layoutWeb).mock.calls.at(-1)?.[1]?.previous

  it('drops the dense look positions when the web turns normal again', () => {
    const { rerender } = render(<AgentWeb islands={[island('a', DENSE_NODE_COUNT + 1)]} />)
    drag()
    rerender(<AgentWeb islands={[island('a', 3)]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(2)
    expect(vi.mocked(layoutWeb).mock.calls[1]?.[1]?.dense).toBe(false)
    expect(previousOfLast()?.size).toBe(0)
  })

  it('drops the normal look positions when the web turns dense', () => {
    const { rerender } = render(<AgentWeb islands={[island('a', 3)]} />)
    drag()
    rerender(<AgentWeb islands={[island('a', DENSE_NODE_COUNT + 1)]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(2)
    expect(vi.mocked(layoutWeb).mock.calls[1]?.[1]?.dense).toBe(true)
    expect(previousOfLast()?.size).toBe(0)
  })
})

describe('AgentWeb re-fit and clusters', () => {
  it("Re-fit fits the view to every island's cluster target", () => {
    render(<AgentWeb islands={[island('a', 3), island('b', 2)]} />)
    fitView.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Re-fit' }))
    expect(fitView).toHaveBeenCalledTimes(1)
    const ids = fitIds(lastFit())
    expect(ids).toBeDefined()
    expect(ids).toHaveLength(2)
    expect(ids?.every((id) => id.startsWith('cluster:'))).toBe(true)
  })

  it('each island has a "Zoom to cluster" target named for its root and charge', () => {
    render(<AgentWeb islands={[island('a', 3), island('b', 2)]} />)
    const buttons = clusterButtons()
    expect(buttons).toHaveLength(2)
    expect(screen.getByRole('button', { name: /^Zoom to cluster.*role-a-1/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Zoom to cluster.*repo-a#1/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Zoom to cluster.*role-b-1/ })).toBeInTheDocument()
  })

  it('a cluster name falls back to the root name, and omits an unknown charge', () => {
    const a = withAgent(island('a', 2), 1, { role: null, name: 'lead-agent', chargeKey: null })
    render(<AgentWeb islands={[a]} />)
    const cluster = screen.getByRole('button', { name: /^Zoom to cluster/ })
    expect(cluster).toHaveAccessibleName(/lead-agent/)
    expect(cluster).not.toHaveAccessibleName(/null|undefined/)
  })

  it("tapping a cluster fits the view to that island's cluster target only", () => {
    render(<AgentWeb islands={[island('a', 3), island('b', 2)]} />)
    fitView.mockClear()
    fireEvent.click(screen.getByRole('button', { name: /^Zoom to cluster.*role-b-1/ }))
    expect(fitView).toHaveBeenCalledTimes(1)
    const ids = fitIds(lastFit())
    expect(ids).toHaveLength(1)
    expect(ids?.[0]).toMatch(/^cluster:.*:b$/)
  })
})

describe('AgentWeb cluster focus', () => {
  it('shows a keyboard focus ring from library tokens on a cluster target', () => {
    render(<AgentWeb islands={[island('a', 3)]} />)
    expect(clusterButtons()[0]).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-ring')
    // Forced-colors mode drops the ring (a box shadow) and paints a transparent outline.
    expect(clusterButtons()[0]).toHaveClass(
      'focus-visible:outline',
      'focus-visible:outline-2',
      'focus-visible:outline-transparent',
    )
    expect(clusterButtons()[0]).not.toHaveClass('focus-visible:outline-none')
  })
})

describe('AgentWeb motion', () => {
  /** Runs every view move the web makes; returns how long each one animates, ms. */
  const moveDurations = (): number[] => {
    const { rerender } = render(<AgentWeb islands={[island('a', 3)]} />)
    fitView.mockClear()
    rerender(<AgentWeb islands={[island('a', 3), island('b', 2)]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Re-fit' }))
    fireEvent.click(screen.getByRole('button', { name: /^Zoom to cluster.*role-b-1/ }))
    setZoom(0.4)
    fireEvent.click(nodeButton('a', 2))
    expect(fitView).toHaveBeenCalledTimes(3)
    expect(centerCalls).toHaveLength(1)
    const options = [...fitView.mock.calls.map(([o]) => o as { duration?: number }), ...centerCalls]
    return options.map((o) => o.duration ?? 0)
  }

  it('animates auto-fit, Re-fit, a cluster zoom and a tap-zoom over 300ms', () => {
    expect(moveDurations()).toEqual([300, 300, 300, 300])
  })

  it('moves the view at once when the user prefers reduced motion', () => {
    reduceMotion()
    expect(moveDurations()).toEqual([0, 0, 0, 0])
  })
})

describe('AgentWeb node tap', () => {
  it('focuses the agent when it is big enough to tap', () => {
    const f = focus(11)
    render(<AgentWeb islands={[withAgent(island('a', 3), 2, { focus: f })]} />)
    expect(nodeSizePx(1, false)).toBeGreaterThanOrEqual(MIN_TAP_PX)
    fireEvent.click(nodeButton('a', 2))
    expect(focusTerminal).toHaveBeenCalledTimes(1)
    expect(focusTerminal).toHaveBeenCalledWith(f)
    expect(centerCalls).toHaveLength(0)
  })

  it.each([1, 0.4])(
    'gives an agent with no terminal no tap at all at zoom %f: no focus and no zoom',
    (zoom) => {
      setZoom(zoom)
      render(<AgentWeb islands={[withAgent(island('a', 3), 2, { focus: null })]} />)
      const node = nodeEl(nodeKey('a', 2))
      expect(within(node).queryByRole('button')).toBeNull()
      fireEvent.click(within(node).getByRole('group'))
      expect(focusTerminal).not.toHaveBeenCalled()
      expect(centerCalls).toHaveLength(0)
    },
  )

  it('shows an alert when the focus is rejected, and clears it on the next success', async () => {
    const f = focus(12)
    render(<AgentWeb islands={[withAgent(island('a', 3), 2, { focus: f })]} />)
    vi.mocked(focusTerminal).mockRejectedValueOnce(new Error('no terminal'))
    fireEvent.click(nodeButton('a', 2))
    expect(await screen.findByRole('alert')).toHaveClass('text-destructive-text')
    fireEvent.click(nodeButton('a', 2))
    await act(() => Promise.resolve())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a dense node below the tap size zooms toward it instead of focusing', () => {
    const f = focus(13)
    const dense = island('a', DENSE_NODE_COUNT + 1)
    render(<AgentWeb islands={[withAgent(dense, 2, { focus: f, depth: 3 })]} />)
    const size = nodeSizePx(3, true)
    expect(size).toBeLessThan(MIN_TAP_PX)
    fireEvent.click(nodeButton('a', 2))
    expect(focusTerminal).not.toHaveBeenCalled()
    expect(centerCalls).toHaveLength(1)
    const call = centerCalls[0]
    expect(call?.zoom).toBeDefined()
    expect((call?.zoom ?? 0) * size).toBeGreaterThanOrEqual(MIN_TAP_PX)
    const el = nodeEl(nodeKey('a', 2))
    expect(Math.abs((call?.x ?? NaN) - Number(el.dataset.x))).toBeLessThanOrEqual(size)
    expect(Math.abs((call?.y ?? NaN) - Number(el.dataset.y))).toBeLessThanOrEqual(size)
  })

  it('a dense node is tappable once the zoom brings it to the tap size', () => {
    const f = focus(14)
    const dense = island('a', DENSE_NODE_COUNT + 1)
    setZoom(MIN_TAP_PX / nodeSizePx(3, true) + 0.01)
    render(<AgentWeb islands={[withAgent(dense, 2, { focus: f, depth: 3 })]} />)
    fireEvent.click(nodeButton('a', 2))
    expect(focusTerminal).toHaveBeenCalledWith(f)
    expect(centerCalls).toHaveLength(0)
  })

  it('a normal node zoomed far out is not tappable and zooms toward it', () => {
    const f = focus(15)
    setZoom(0.4)
    render(<AgentWeb islands={[withAgent(island('a', 3), 2, { focus: f })]} />)
    fireEvent.click(nodeButton('a', 2))
    expect(focusTerminal).not.toHaveBeenCalled()
    expect(centerCalls).toHaveLength(1)
  })
})
