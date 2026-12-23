import type { NodeProps } from '@xyflow/react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetFlow, setZoom } from '../../../tests/xyflow-mock'
import type { GraphAgent } from '../types'
import { AgentNode, type AgentFlowNode, type AgentNodeData } from './AgentNode'
import { MAX_ZOOM, MIN_ZOOM } from './AgentWeb'
import { LABEL_SIDE_PX } from './layout'
import {
  DENSE_ALL_LABELS_ZOOM,
  HALO_SCREEN_PX,
  HUB_CHILD_COUNT,
  MIN_DENSE_FIT_ZOOM,
  LABEL_GAP_PX,
  RING_GAP_PX,
  haloReachPx,
  nodeSizePx,
} from './rules'

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  ...(await import('../../../tests/xyflow-mock')),
}))

afterEach(resetFlow)

/** A dense web fitted at its floor zoom. */
const FITTED = MIN_DENSE_FIT_ZOOM
/** Just under the all-labels threshold. */
const BELOW = DENSE_ALL_LABELS_ZOOM - 1e-9

const agent = (over: Partial<GraphAgent> = {}): GraphAgent => ({
  id: 1,
  parent: null,
  kind: 'orchestrator',
  role: 'implementer',
  chargeKey: 'demo#7',
  name: 'agent-one',
  state: 'working',
  costUsd: 1.5,
  contextPct: 42,
  depth: 0,
  focus: { pid: 1, sessionId: 'uuid-1', title: 't1', kind: 'interactive' },
  ...over,
})

const renderNode = (a: GraphAgent, dense = false, childCount = 0) => {
  const data: AgentNodeData = { agent: a, dense, childCount }
  const props = { id: 'k', data } as unknown as NodeProps<AgentFlowNode>
  return render(<AgentNode {...props} />)
}

const button = (): HTMLElement => screen.getByRole('button')

/** The needs-you halo's on-screen width at `zoom`, or null when the node sets none. */
const haloScreenPx = (zoom: number): number | null => {
  const flowPx = button().style.getPropertyValue('--agent-node-halo')
  return flowPx === '' ? null : Number.parseFloat(flowPx) * zoom
}

/** Text a sighted user sees: everything outside `.sr-only` subtrees. */
const visibleText = (root: HTMLElement): string => {
  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
    if (node instanceof HTMLElement && node.classList.contains('sr-only')) return ''
    return [...node.childNodes].map(walk).join(' ')
  }
  return walk(root)
}

describe('AgentNode, normal look', () => {
  it('is a button named by role, charge and state words', () => {
    renderNode(agent())
    const named = screen.getByRole('button', { name: /implementer/ })
    expect(named).toHaveAccessibleName(/demo#7/)
    expect(named).toHaveAccessibleName(/working/)
  })

  it('shows cost to two places and context percent', () => {
    renderNode(agent({ costUsd: 12 }))
    expect(screen.getByText('$12.00')).toBeInTheDocument()
    expect(screen.getByText('42%')).toBeInTheDocument()
  })

  it('rounds cost to two places', () => {
    renderNode(agent({ costUsd: 0.5 }))
    expect(screen.getByText('$0.50')).toBeInTheDocument()
  })

  it('leaves out charge, cost and context when unknown', () => {
    renderNode(agent({ chargeKey: null, costUsd: null, contextPct: null }))
    expect(button()).not.toHaveAccessibleName(/demo#7/)
    expect(screen.queryByText(/\$/)).toBeNull()
    expect(screen.queryByText(/%/)).toBeNull()
    expect(screen.queryByRole('meter', { hidden: true })).toBeNull()
  })

  it('names the node by role, else agent name, else kind', () => {
    const { unmount } = renderNode(agent({ role: null, name: 'agent-one' }))
    expect(screen.getByRole('button', { name: /agent-one/ })).toBeInTheDocument()
    unmount()
    renderNode(agent({ role: null, name: null, kind: 'teammate' }))
    expect(screen.getByRole('button', { name: /teammate/ })).toBeInTheDocument()
  })

  it.each([
    ['working', 'working', 'working'],
    ['needs_you', 'needs you', 'needs-you'],
    ['idle', 'idle', 'idle'],
    ['done', 'done', 'done'],
  ] as const)('state %s reads "%s" and maps to the ring state %s', (state, words, ring) => {
    renderNode(agent({ state }))
    expect(button()).toHaveAccessibleName(new RegExp(words))
    expect(button()).toHaveAttribute('data-state', ring)
  })

  it('draws the root at root size and others at default size', () => {
    const { unmount } = renderNode(agent({ depth: 0 }))
    expect(button()).toHaveAttribute('data-size', 'root')
    unmount()
    renderNode(agent({ depth: 2 }))
    expect(button()).toHaveAttribute('data-size', 'default')
  })

  it.each([0, 2])(
    'gives "needs you" its own unbroken line, as wide as the label footprint, at depth %i',
    (depth) => {
      renderNode(agent({ state: 'needs_you', depth }))
      expect(button()).toHaveClass(
        '[&_[data-slot=detail]]:flex-wrap',
        '[&_[data-slot=detail]]:gap-y-0',
        '[&_[data-slot=detail]]:w-(--detail-width)',
        '[&_[data-slot=state]]:order-last',
        '[&_[data-slot=state]]:basis-full',
        '[&_[data-slot=state]]:whitespace-nowrap',
      )
      expect(button().style.getPropertyValue('--detail-width')).toBe(
        `${nodeSizePx(depth, false) + 2 * LABEL_SIDE_PX}px`,
      )
    },
  )

  it.each([
    // [chargeKey, costUsd, what is left beside "needs you"]: a dot only between two of them.
    ['demo#7', 1.5, 'demo#7 · $1.50'],
    ['demo#7', null, 'demo#7'],
    [null, 1.5, '$1.50'],
    [null, null, ''],
  ])('keeps no stray dot with charge %s and cost %s', (chargeKey, costUsd, left) => {
    renderNode(agent({ state: 'needs_you', chargeKey, costUsd }))
    const detail = button().querySelector('[data-slot="detail"]') as HTMLElement
    // jsdom applies no stylesheet: take the node's two hiding classes as the selectors they are.
    const hidden = [...button().classList]
      .filter((c) => c.endsWith(':hidden'))
      .map((c) => c.slice(1, -']:hidden'.length).replaceAll('_', ' ').replace('&', ':scope'))
    expect(hidden).toHaveLength(2)
    const gone = hidden.flatMap((selector) => [...button().querySelectorAll(selector)])
    const row = [...detail.children].filter(
      (c) => !gone.includes(c) && c.getAttribute('data-slot') !== 'state',
    )
    expect(row.map((c) => c.textContent).join(' ')).toBe(left)
  })

  it.each(['working', 'idle', 'done'] as const)(
    'leaves the %s detail line as the ring draws it',
    (state) => {
      renderNode(agent({ state }))
      expect(button().className).not.toContain('data-slot=')
      expect(button().style.getPropertyValue('--detail-width')).toBe('')
    },
  )

  it.each([MIN_ZOOM, 0.5, 1, MAX_ZOOM])(
    'keeps the needs-you halo HALO_SCREEN_PX wide on screen at zoom %f',
    (zoom) => {
      setZoom(zoom)
      renderNode(agent({ state: 'needs_you' }))
      expect(haloScreenPx(zoom)).toBeCloseTo(HALO_SCREEN_PX, 9)
    },
  )

  it('sets no halo width on a node that does not need you', () => {
    setZoom(0.5)
    renderNode(agent({ state: 'idle' }))
    expect(haloScreenPx(0.5)).toBeNull()
  })

  it('carries state by library tokens only: no inline colour or hex', () => {
    const { container } = renderNode(agent({ state: 'needs_you' }))
    expect(container.innerHTML).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i)
    for (const el of container.querySelectorAll('[style]')) {
      expect(el.getAttribute('style')).not.toMatch(/color|background|fill|stroke/i)
    }
  })
})

describe('AgentNode, dense look', () => {
  it.each([0, 1, 3, 9])(
    'depth %i is dense-sized with width and height from nodeSizePx',
    (depth) => {
      const { container } = renderNode(agent({ depth }), true)
      expect(button()).toHaveAttribute('data-size', 'dense')
      const px = `${nodeSizePx(depth, true)}px`
      const sized = [...container.querySelectorAll<HTMLElement>('[style]')].filter(
        (el) => el.style.width === px && el.style.height === px,
      )
      expect(sized.length).toBeGreaterThan(0)
    },
  )

  it('an unlabelled node shows no label text but keeps its full accessible name', () => {
    setZoom(FITTED)
    const { container } = renderNode(agent({ depth: 2, state: 'working' }), true, 0)
    const text = visibleText(container)
    expect(text).not.toMatch(/implementer/)
    expect(text).not.toMatch(/working/)
    expect(text).not.toMatch(/needs you/i)
    expect(button()).toHaveAccessibleName(/implementer/)
    expect(button()).toHaveAccessibleName(/demo#7/)
    expect(button()).toHaveAccessibleName(/working/)
  })

  it('a root shows its role when fitted', () => {
    setZoom(FITTED)
    const { container } = renderNode(agent({ depth: 0 }), true, 0)
    expect(visibleText(container)).toMatch(/implementer/)
  })

  it('a hub shows no label when fitted', () => {
    setZoom(FITTED)
    const { container } = renderNode(agent({ depth: 2 }), true, HUB_CHILD_COUNT)
    expect(visibleText(container)).not.toMatch(/implementer/)
  })

  it('a needs-you hub shows no text when fitted', () => {
    setZoom(FITTED)
    const { container } = renderNode(agent({ depth: 2, state: 'needs_you' }), true, HUB_CHILD_COUNT)
    expect(visibleText(container).trim()).toBe('')
  })

  it('a root that needs you shows its name and says it needs you when fitted', () => {
    setZoom(FITTED)
    const { container } = renderNode(agent({ depth: 0, state: 'needs_you' }), true, 0)
    expect(visibleText(container)).toMatch(/implementer/)
    expect(visibleText(container)).toMatch(/needs you/i)
  })

  it.each([0.1, FITTED, BELOW, DENSE_ALL_LABELS_ZOOM, 2])(
    'a node that needs you is never silent at zoom %f: the ring keeps its needs-you halo',
    (zoom) => {
      setZoom(zoom)
      renderNode(agent({ depth: 3, state: 'needs_you' }), true, 0)
      // The library's dense needs-you mark: a halo ring around the dot (shape, not colour alone).
      expect(button()).toHaveAttribute('data-state', 'needs-you')
      expect(haloScreenPx(zoom)).toBeCloseTo(HALO_SCREEN_PX, 9)
      expect(button()).toHaveAccessibleName(/needs you/)
    },
  )

  it('a node that does not need you carries no halo', () => {
    setZoom(FITTED)
    renderNode(agent({ depth: 3, state: 'working' }), true, 0)
    expect(button()).not.toHaveAttribute('data-state', 'needs-you')
    expect(haloScreenPx(FITTED)).toBeNull()
  })

  it('a hub shows its role from the threshold zoom', () => {
    setZoom(DENSE_ALL_LABELS_ZOOM)
    const { container } = renderNode(agent({ depth: 2 }), true, HUB_CHILD_COUNT)
    expect(visibleText(container)).toMatch(/implementer/)
    expect(visibleText(container)).not.toMatch(/needs you/i)
  })

  it('a needs-you hub shows its role and says it needs you from the threshold zoom', () => {
    setZoom(DENSE_ALL_LABELS_ZOOM)
    const { container } = renderNode(agent({ depth: 2, state: 'needs_you' }), true, HUB_CHILD_COUNT)
    expect(visibleText(container)).toMatch(/implementer/)
    expect(visibleText(container)).toMatch(/needs you/i)
  })

  it.each([0.1, FITTED, BELOW, DENSE_ALL_LABELS_ZOOM, 2, 4])(
    'a leaf, even one that needs you, shows no text at zoom %f but keeps its accessible name',
    (zoom) => {
      setZoom(zoom)
      const { container } = renderNode(agent({ depth: 3, state: 'needs_you' }), true, 0)
      expect(visibleText(container).trim()).toBe('')
      expect(button()).toHaveAccessibleName(/implementer/)
      expect(button()).toHaveAccessibleName(/needs you/)
    },
  )

  it('a hub label at the threshold is natural size, never enlarged', () => {
    setZoom(DENSE_ALL_LABELS_ZOOM)
    const { container } = renderNode(agent({ depth: 2 }), true, HUB_CHILD_COUNT)
    const scaled = [...container.querySelectorAll<HTMLElement>('[style]')].filter((el) =>
      /scale\((?!1\))/.test(el.style.transform),
    )
    expect(scaled).toEqual([])
  })
})

describe('AgentNode, normal look at any zoom', () => {
  it.each([0.1, FITTED, BELOW, DENSE_ALL_LABELS_ZOOM, 2])(
    'renders the same markup at zoom %f as at zoom 1, but for the halo width',
    (zoom) => {
      const node = agent({ depth: 2, state: 'needs_you' })
      // Only the needs-you halo's flow width, and the label offset that clears its reach, follow the
      // zoom (so the halo's screen width does not).
      const markup = (html: string) =>
        html
          .replace(/--agent-node-halo:\s*[\d.e+-]+px;?/, '')
          .replace(/--halo-label-extra:\s*[\d.e+-]+px;?/, '')
      setZoom(1)
      const atOne = renderNode(node).container.innerHTML
      cleanup()
      setZoom(zoom)
      const atZoom = renderNode(node).container.innerHTML
      expect(markup(atZoom)).toBe(markup(atOne))
      expect(atZoom).toMatch(/--agent-node-halo/)
    },
  )

  it.each([0.1, 1, 2])('hangs a waiting label clear of the halo at zoom %f', (zoom) => {
    setZoom(zoom)
    const { container } = renderNode(agent({ depth: 2, state: 'needs_you' }))
    const extra = parseFloat(
      container
        .querySelector<HTMLElement>('[style*="--halo-label-extra"]')
        ?.style.getPropertyValue('--halo-label-extra') ?? '',
    )
    // The ring's own 8px gap plus the extra clears the halo's reach by LABEL_GAP_PX.
    expect(RING_GAP_PX + extra).toBeCloseTo(haloReachPx(zoom) + LABEL_GAP_PX, 5)
  })

  it('applies the label offset as a margin under the ring disc, on a ring with the 8px gap', () => {
    setZoom(0.1)
    const { container } = renderNode(agent({ depth: 2, state: 'needs_you' }))
    const ring = container.querySelector<HTMLElement>('[style*="--halo-label-extra"]')
    expect(ring).toHaveClass('[&>:first-child]:mb-(--halo-label-extra)', 'gap-2')
    expect(RING_GAP_PX).toBe(8)
  })

  it('leaves the ring gap alone for a node that does not wait', () => {
    setZoom(0.1)
    const { container } = renderNode(agent({ depth: 2, state: 'working' }))
    expect(container.querySelector('[style*="--halo-label-extra"]')).toBeNull()
  })

  it('draws no extra label beside the ring', () => {
    setZoom(FITTED)
    const { container } = renderNode(agent({ depth: 2 }))
    const outsideRing = [...container.querySelectorAll('[aria-hidden="true"]')].filter(
      (el) => !el.closest('button'),
    )
    expect(outsideRing).toEqual([])
  })
})

describe('AgentNode with no terminal to focus', () => {
  it.each([
    ['normal', false],
    ['dense', true],
  ])('in the %s look is a plain group no one can focus, and still says who it is', (_, dense) => {
    renderNode(agent({ focus: null }), dense)
    expect(screen.queryByRole('button')).toBeNull()
    const group = screen.getByRole('group', { name: 'implementer' })
    expect(group).not.toHaveAttribute('tabindex')
    expect(group).toHaveTextContent(/implementer/)
    expect(group).toHaveTextContent(/working/)
  })
})

describe('AgentNode type', () => {
  it('sets the cost in the mono face with tabular figures', () => {
    renderNode(agent({ costUsd: 0.5 }))
    expect(screen.getByText('$0.50')).toHaveClass('font-mono', 'tabular-nums')
  })
})

describe('AgentNode, dense, in forced-colors mode', () => {
  // Forced colours repaint a background-only disc as Canvas and drop the halo's box shadow.
  const DOT = 'forced-colors:[&>[data-slot=dot]]'

  it('paints the disc in a system colour, which forced colours keep', () => {
    renderNode(agent({ depth: 2 }), true)
    expect(button()).toHaveClass(`${DOT}:bg-[color:CanvasText]`)
  })

  it.each(['idle', 'done'] as const)('greys the disc of an agent that is %s', (state) => {
    renderNode(agent({ state, depth: 2 }), true)
    expect(button()).toHaveAttribute('data-state', state)
    expect(button()).toHaveClass(
      `forced-colors:data-[state=${state}]:[&>[data-slot=dot]]:bg-[color:GrayText]`,
    )
  })

  it('rings a disc that needs you with an outline, and pushes the focus outline past it', () => {
    renderNode(agent({ state: 'needs_you', depth: 2 }), true)
    const halo = 'forced-colors:data-[state=needs-you]:[&>[data-slot=dot]]'
    expect(button()).toHaveClass(
      `${halo}:outline-solid`,
      `${halo}:outline-[length:var(--agent-node-halo,2px)]`,
      `${halo}:outline-offset-[var(--agent-node-halo,2px)]`,
      `${halo}:outline-[color:CanvasText]`,
      'forced-colors:data-[state=needs-you]:focus-visible:outline-offset-[calc(2*var(--agent-node-halo,2px)+2px)]',
    )
  })
})
