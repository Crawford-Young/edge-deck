import { NodeChangeset } from '@xyflow/react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reduceMotion } from '../../../tests/reduce-motion'
import { centerCalls, fitView, flowProps, resetFlow, setZoom } from '../../../tests/xyflow-mock'
import { openUrl } from '../../api'
import type { CloudIsland, CloudNode } from '../types'
import { FIT_FRAME_PADDING } from './AgentWeb'
import { CloudWeb } from './CloudWeb'
import { layoutWeb } from './layout'
import { BLOCKED_TAG, DENSE_NODE_COUNT, MIN_TAP_PX, nodeKey, nodeSizePx } from './rules'

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  ...(await import('../../../tests/xyflow-mock')),
}))

vi.mock('../../api', () => ({ openUrl: vi.fn() }))

vi.mock('./layout', async (importOriginal) => {
  const real = await importOriginal<typeof import('./layout')>()
  return { ...real, layoutWeb: vi.fn(real.layoutWeb) }
})

const PAGE = 'https://claude.ai/code/session_placeholder'

/** A top-level session (id 1) plus `count - 1` workers under it. */
const island = (sessionId: string, count: number, over: Partial<CloudNode> = {}): CloudIsland => {
  const nodes: CloudNode[] = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    title: `title-${sessionId}-${i + 1}`,
    status: 'working',
    model: null,
    url: null,
    depth: i === 0 ? 0 : 1,
    ...over,
  }))
  return {
    sessionId,
    nodes,
    edges: nodes.slice(1).map((n) => ({ parent: 1, child: n.id })),
  }
}

const withNode = (isl: CloudIsland, id: number, over: Partial<CloudNode>): CloudIsland => ({
  ...isl,
  nodes: isl.nodes.map((n) => (n.id === id ? { ...n, ...over } : n)),
})

/** A session's ring (a button when it opens a page, else a plain group), found by its text. */
const nodeRing = (sessionId: string, id: number): HTMLElement => {
  const name = new RegExp(`\\btitle-${sessionId}-${id}(?!\\d)`)
  const found = [...document.querySelectorAll<HTMLElement>('[data-size]')].filter((el) =>
    name.test(el.textContent ?? ''),
  )
  const [only] = found
  if (found.length !== 1 || !only) throw new Error(`expected one node, found ${found.length}`)
  return only
}

const clusterIds = (): string[] =>
  (flowProps().nodes ?? []).filter((n) => n.type === 'cluster').map((n) => n.id)

const lastFitIds = (): string[] => {
  const options = fitView.mock.calls.at(-1)?.[0] as { nodes?: { id: string }[] } | undefined
  return (options?.nodes ?? []).map((n) => n.id)
}

const VP = { x: 0, y: 0, zoom: 1 }
const mouse = (type: string, x: number, y: number): MouseEvent =>
  new MouseEvent(type, { clientX: x, clientY: y })
const touch = (type: string, ...points: [number, number][]): TouchEvent =>
  Object.assign(new Event(type), {
    touches: points.map(([clientX, clientY]) => ({ clientX, clientY })),
  }) as unknown as TouchEvent

beforeEach(() => {
  resetFlow()
  vi.mocked(layoutWeb).mockClear()
  vi.mocked(openUrl).mockReset()
  vi.mocked(openUrl).mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('CloudWeb surface', () => {
  it('renders one cloud node per session and parent-to-child edges', () => {
    const a = island('a', 3)
    const b = island('b', 2)
    render(<CloudWeb islands={[a, b]} />)
    const agents = (flowProps().nodes ?? []).filter((n) => n.type === 'cloud').map((n) => n.id)
    expect(agents.sort()).toEqual(
      [nodeKey('a', 1), nodeKey('a', 2), nodeKey('a', 3), nodeKey('b', 1), nodeKey('b', 2)].sort(),
    )
    expect((flowProps().edges ?? []).map((e) => [e.source, e.target])).toEqual(
      expect.arrayContaining([
        [nodeKey('a', 1), nodeKey('a', 2)],
        [nodeKey('a', 1), nodeKey('a', 3)],
        [nodeKey('b', 1), nodeKey('b', 2)],
      ]),
    )
    expect(flowProps().edges).toHaveLength(3)
    expect(nodeRing('a', 2)).toHaveTextContent(/\bcloud\b/)
  })

  it('drops an edge to a session the island does not list', () => {
    const a = {
      ...island('a', 2),
      edges: [
        { parent: 1, child: 2 },
        { parent: 1, child: 9 },
      ],
    }
    render(<CloudWeb islands={[a]} />)
    expect(flowProps().edges).toHaveLength(1)
  })

  it('strokes edges in half-strength muted foreground, read from the library token', () => {
    render(<CloudWeb islands={[island('a', 3)]} />)
    expect(flowProps().className?.split(' ')).toContain(
      '[--xy-edge-stroke:rgb(var(--muted-foreground)/0.5)]',
    )
    // Forced colours paint over a half-strength line: the system's text colour keeps it visible.
    expect(flowProps().className?.split(' ')).toContain(
      'forced-colors:[--xy-edge-stroke:CanvasText]',
    )
  })

  it('keeps edges decorative and the flow non-editable, panning and zooming', () => {
    render(<CloudWeb islands={[island('a', 3)]} />)
    const p = flowProps()
    for (const e of p.edges ?? []) {
      expect(e.focusable).toBe(false)
      expect(e.selectable).toBe(false)
      expect(e.domAttributes).toEqual({ 'aria-hidden': true })
    }
    expect(p.nodesConnectable).toBe(false)
    expect(p.deleteKeyCode ?? null).toBeNull()
    expect(p.forceColorMode).toBe('dark')
    // A press starts the pan at once, so onMoveStart sees where it began (the tap slop's origin).
    expect(p.paneDragThreshold).toBe(0)
    expect(p.fitView).toBe(true)
    expect(p.fitViewOptions).toEqual({
      nodes: clusterIds().map((id) => ({ id })),
      padding: FIT_FRAME_PADDING,
    })
  })

  it('uses the dense look past the dense count, across islands', () => {
    render(<CloudWeb islands={[island('a', DENSE_NODE_COUNT), island('b', 1)]} />)
    expect(nodeRing('a', 2)).toHaveAttribute('data-size', 'dense')
  })

  it('stacks a dense root over a hub over the rest, so no hub disc covers its hanging name', () => {
    const base = island('a', DENSE_NODE_COUNT + 1)
    const under2 = new Set([3, 4, 5])
    const hubbed: CloudIsland = {
      ...base,
      nodes: base.nodes.map((n) => (under2.has(n.id) ? { ...n, depth: 2 } : n)),
      edges: base.edges.map((e) => (under2.has(e.child) ? { ...e, parent: 2 } : e)),
    }
    render(<CloudWeb islands={[hubbed]} />)
    const z = new Map(
      (flowProps().nodes ?? []).filter((n) => n.type === 'cloud').map((n) => [n.id, n.zIndex ?? 0]),
    )
    const [root, hub, leaf] = [1, 2, 3].map((id) => z.get(nodeKey('a', id)) as number)
    expect(root).toBeGreaterThan(hub as number)
    expect(hub).toBeGreaterThan(leaf as number)
  })

  it('lifts nothing in the normal look', () => {
    render(<CloudWeb islands={[island('a', 4)]} />)
    const zs = (flowProps().nodes ?? []).filter((n) => n.type === 'cloud').map((n) => n.zIndex)
    expect(zs.every((z) => z === 0)).toBe(true)
  })

  it('uses the normal look at the dense count', () => {
    render(<CloudWeb islands={[island('a', DENSE_NODE_COUNT)]} />)
    expect(nodeRing('a', 2)).toHaveAttribute('data-size', 'default')
  })
})

describe('CloudWeb clusters and Re-fit', () => {
  it('each island has a "Zoom to cluster" target named for its top-level session', () => {
    render(<CloudWeb islands={[island('a', 3), island('b', 2)]} />)
    expect(screen.getAllByRole('button', { name: /^Zoom to cluster/ })).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Zoom to cluster title-b-1' })).toBeInTheDocument()
  })

  it('names a cluster after its first session when none is at depth 0, and skips an empty one', () => {
    const orphan: CloudIsland = {
      sessionId: 'o',
      nodes: [{ id: 5, title: 'orphan', status: 'working', model: null, url: null, depth: 2 }],
      edges: [],
    }
    render(<CloudWeb islands={[orphan, { sessionId: 'e', nodes: [], edges: [] }]} />)
    const clusters = screen.getAllByRole('button', { name: /^Zoom to cluster/ })
    expect(clusters).toHaveLength(1)
    expect(clusters[0]).toHaveAccessibleName('Zoom to cluster orphan')
  })

  it("tapping a cluster fits that island's target only", () => {
    render(<CloudWeb islands={[island('a', 3), island('b', 2)]} />)
    fitView.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Zoom to cluster title-b-1' }))
    expect(fitView).toHaveBeenCalledTimes(1)
    expect(lastFitIds()).toHaveLength(1)
    expect(lastFitIds()[0]).toMatch(/:b$/)
  })

  it('Re-fit fits every cluster, clear of the Re-fit corner', () => {
    render(<CloudWeb islands={[island('a', 3), island('b', 2)]} />)
    fitView.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Re-fit' }))
    expect(fitView).toHaveBeenCalledTimes(1)
    expect(lastFitIds().sort()).toEqual(clusterIds().sort())
    expect(fitView.mock.calls.at(-1)?.[0]).toMatchObject({ padding: FIT_FRAME_PADDING })
  })
})

describe('CloudWeb motion', () => {
  /** Runs every view move the web makes; returns how long each one animates, ms. */
  const moveDurations = (): number[] => {
    const a = island('a', 3, { url: PAGE })
    const { rerender } = render(<CloudWeb islands={[a]} />)
    fitView.mockClear()
    rerender(<CloudWeb islands={[a, island('b', 2)]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Re-fit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Zoom to cluster title-b-1' }))
    setZoom(0.4)
    fireEvent.click(nodeRing('a', 2))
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

describe('CloudWeb node tap', () => {
  it('makes only sessions with a page buttons; the rest are plain groups no one can focus', () => {
    render(<CloudWeb islands={[withNode(island('a', 3), 2, { url: PAGE })]} />)
    expect(nodeRing('a', 2).tagName).toBe('BUTTON')
    for (const id of [1, 3]) {
      expect(nodeRing('a', id).tagName).not.toBe('BUTTON')
      expect(nodeRing('a', id)).toHaveAttribute('role', 'group')
      expect(nodeRing('a', id)).not.toHaveAttribute('tabindex')
    }
  })

  it("opens a tappable session's page", () => {
    render(<CloudWeb islands={[withNode(island('a', 3), 2, { url: PAGE })]} />)
    fireEvent.click(nodeRing('a', 2))
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(PAGE)
    expect(centerCalls).toHaveLength(0)
  })

  it('does nothing for a session with no page', () => {
    render(<CloudWeb islands={[island('a', 3)]} />)
    fireEvent.click(nodeRing('a', 2))
    expect(openUrl).not.toHaveBeenCalled()
    expect(centerCalls).toHaveLength(0)
  })

  it('shows an alert when the page does not open, and clears it on the next success', async () => {
    render(<CloudWeb islands={[withNode(island('a', 3), 2, { url: PAGE })]} />)
    vi.mocked(openUrl).mockRejectedValueOnce(new Error('refused'))
    fireEvent.click(nodeRing('a', 2))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not open that page')
    expect(alert).toHaveClass('text-destructive-text')
    fireEvent.click(nodeRing('a', 2))
    await act(() => Promise.resolve())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a session drawn below the tap size zooms toward it instead of opening', () => {
    setZoom(0.4)
    render(<CloudWeb islands={[withNode(island('a', 3), 2, { url: PAGE })]} />)
    const size = nodeSizePx(1, false)
    fireEvent.click(nodeRing('a', 2))
    expect(openUrl).not.toHaveBeenCalled()
    expect(centerCalls).toHaveLength(1)
    expect((centerCalls[0]?.zoom ?? 0) * size).toBeGreaterThanOrEqual(MIN_TAP_PX)
  })

  it('gives a session with no page no tap at all: no open and no zoom, even drawn small', () => {
    setZoom(0.4)
    render(<CloudWeb islands={[island('a', 3)]} />)
    fireEvent.click(nodeRing('a', 2))
    expect(openUrl).not.toHaveBeenCalled()
    expect(centerCalls).toHaveLength(0)
  })
})

describe('CloudWeb dense label room', () => {
  const dense = (): CloudIsland => island('a', DENSE_NODE_COUNT + 1)

  it('lays out with the "blocked" line as the tag every root and hub reserves', () => {
    render(<CloudWeb islands={[dense()]} />)
    expect(vi.mocked(layoutWeb).mock.calls[0]?.[1]?.tag).toBe(BLOCKED_TAG)
  })

  it('lays out again when a dense root is retitled, never when it or a leaf is blocked', () => {
    const a = dense()
    const { rerender } = render(<CloudWeb islands={[a]} />)
    rerender(<CloudWeb islands={[withNode(a, 3, { status: 'blocked', title: 'x' })]} />)
    rerender(<CloudWeb islands={[withNode(a, 1, { status: 'blocked' })]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(1)
    // "renamed" (96.75px bound) is wider than "title-a-1" (94.5), both wider than "blocked".
    rerender(<CloudWeb islands={[withNode(a, 1, { status: 'blocked', title: 'renamed' })]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(2)
  })
})

describe('CloudWeb layout', () => {
  it('lays out once, refreshes a status without laying out again, and keeps dragged positions', () => {
    const a = island('a', 3)
    const { rerender } = render(<CloudWeb islands={[a]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(1)
    const dragged = new NodeChangeset([
      { id: nodeKey('a', 2), type: 'position', position: { x: 999, y: -7 }, dragging: true },
    ])
    act(() => flowProps().onNodesChange?.(dragged))
    rerender(<CloudWeb islands={[withNode(a, 2, { status: 'failed' })]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(1)
    expect(nodeRing('a', 2)).toHaveTextContent(/failed/)
    rerender(<CloudWeb islands={[island('a', 4)]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(2)
    expect(vi.mocked(layoutWeb).mock.calls[1]?.[1]?.previous?.get(nodeKey('a', 2))).toEqual({
      x: 999,
      y: -7,
    })
  })
})

describe('CloudWeb look flip', () => {
  const drag = () =>
    act(() =>
      flowProps().onNodesChange?.(
        new NodeChangeset([
          { id: nodeKey('a', 2), type: 'position', position: { x: 999, y: -7 }, dragging: true },
        ]),
      ),
    )
  const previousOfLast = () => vi.mocked(layoutWeb).mock.calls.at(-1)?.[1]?.previous

  it('drops the normal look positions when the web turns dense', () => {
    const { rerender } = render(<CloudWeb islands={[island('a', 3)]} />)
    drag()
    rerender(<CloudWeb islands={[island('a', 3), island('b', DENSE_NODE_COUNT)]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(2)
    expect(vi.mocked(layoutWeb).mock.calls[1]?.[1]?.dense).toBe(true)
    expect(previousOfLast()?.size).toBe(0)
  })

  it('drops the dense look positions when the web turns normal again', () => {
    const dense = [island('a', 3), island('b', DENSE_NODE_COUNT)]
    const { rerender } = render(<CloudWeb islands={dense} />)
    drag()
    rerender(<CloudWeb islands={[island('a', 3)]} />)
    expect(layoutWeb).toHaveBeenCalledTimes(2)
    expect(vi.mocked(layoutWeb).mock.calls[1]?.[1]?.dense).toBe(false)
    expect(previousOfLast()?.size).toBe(0)
  })

  it('keeps survivors within one look', () => {
    const { rerender } = render(<CloudWeb islands={[island('a', 3)]} />)
    drag()
    rerender(<CloudWeb islands={[island('a', 4)]} />)
    expect(previousOfLast()?.get(nodeKey('a', 2))).toEqual({ x: 999, y: -7 })
  })
})

describe('CloudWeb auto-fit', () => {
  const grow = (rerender: (ui: React.ReactElement) => void) =>
    rerender(<CloudWeb islands={[island('a', 3), island('b', 2)]} />)

  it('fits every cluster again on a layout change while the view is untouched', () => {
    const { rerender } = render(<CloudWeb islands={[island('a', 3)]} />)
    fitView.mockClear()
    grow(rerender)
    expect(fitView).toHaveBeenCalledTimes(1)
    expect(lastFitIds().sort()).toEqual(clusterIds().sort())
  })

  it('never moves the view for a refresh that changes no layout', () => {
    const { rerender } = render(<CloudWeb islands={[island('a', 3)]} />)
    fitView.mockClear()
    rerender(<CloudWeb islands={[island('a', 3)]} />)
    expect(fitView).not.toHaveBeenCalled()
  })

  const keepsArmed: Record<string, () => void> = {
    'the library moving the view (no event)': () => {
      flowProps().onMoveStart?.(null, VP)
      flowProps().onMove?.(null, VP)
    },
    'a tap that jitters within the slop': () => {
      flowProps().onMoveStart?.(touch('touchstart', [300, 300]), VP)
      flowProps().onMove?.(touch('touchmove', [302, 301]), VP)
    },
  }
  for (const [name, signal] of Object.entries(keepsArmed)) {
    it(`${name} keeps auto-fit on`, () => {
      const { rerender } = render(<CloudWeb islands={[island('a', 3)]} />)
      act(signal)
      fitView.mockClear()
      grow(rerender)
      expect(fitView).toHaveBeenCalled()
    })
  }

  const disarms: Record<string, () => void> = {
    'a pan': () => {
      flowProps().onMoveStart?.(mouse('mousedown', 100, 100), VP)
      flowProps().onMove?.(mouse('mousemove', 160, 100), VP)
    },
    'a wheel zoom': () => {
      flowProps().onMoveStart?.(new WheelEvent('wheel'), VP)
      flowProps().onMove?.(new WheelEvent('wheel'), VP)
    },
    'a pinch': () => {
      flowProps().onMoveStart?.(touch('touchstart', [100, 100], [200, 200]), VP)
      flowProps().onMove?.(touch('touchmove', [100, 101], [200, 200]), VP)
    },
    'a node drag': () => {
      const node = (flowProps().nodes ?? []).find((n) => n.type === 'cloud')
      if (!node) throw new Error('no cloud node')
      flowProps().onNodeDragStart?.(new MouseEvent('mousedown'), node, [node])
    },
    'a cluster zoom': () => {
      fireEvent.click(screen.getByRole('button', { name: 'Zoom to cluster title-a-1' }))
    },
    'a tap-zoom': () => {
      setZoom(0.4)
      fireEvent.click(nodeRing('a', 2))
    },
  }
  for (const [name, signal] of Object.entries(disarms)) {
    it(`${name} turns auto-fit off until Re-fit`, () => {
      // Sessions with pages: only those take a tap, tap-zoom included.
      const { rerender } = render(<CloudWeb islands={[island('a', 3, { url: PAGE })]} />)
      act(signal)
      fitView.mockClear()
      grow(rerender)
      expect(fitView).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Re-fit' }))
      fitView.mockClear()
      rerender(<CloudWeb islands={[island('a', 3), island('b', 2), island('c', 1)]} />)
      expect(fitView).toHaveBeenCalled()
    })
  }
})
