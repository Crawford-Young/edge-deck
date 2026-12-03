import type { NodeProps } from '@xyflow/react'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetFlow, setZoom } from '../../../tests/xyflow-mock'
import type { CloudNode as CloudNodeT, CloudStatus } from '../types'
import { CloudNode, type CloudFlowNode, type CloudNodeData } from './CloudNode'
import {
  DENSE_ALL_LABELS_ZOOM,
  HUB_CHILD_COUNT,
  LABEL_FONT_PX,
  LABEL_GAP_PX,
  LABEL_LINE_HEIGHT,
  MIN_LABEL_SCREEN_PX,
  nodeSizePx,
} from './rules'

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  ...(await import('../../../tests/xyflow-mock')),
}))

const node = (over: Partial<CloudNodeT> = {}): CloudNodeT => ({
  id: 1,
  title: 'Repo director',
  status: 'working',
  model: null,
  url: null,
  depth: 0,
  ...over,
})

const renderNode = (n: CloudNodeT, dense = false, childCount = 0) => {
  const data: CloudNodeData = { node: n, dense, childCount }
  const props = { id: 'k', data } as unknown as NodeProps<CloudFlowNode>
  return render(<CloudNode {...props} />)
}

const ring = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('button[data-size]')
  if (!el) throw new Error('no ring button')
  return el
}

/** Text a sighted user sees: everything outside `.sr-only` and `aria-hidden` subtrees. */
const visibleText = (root: HTMLElement): string => {
  const walk = (n: Node): string => {
    if (n.nodeType === Node.TEXT_NODE) return n.textContent ?? ''
    if (n instanceof HTMLElement && n.classList.contains('sr-only')) return ''
    if (n instanceof Element && n.getAttribute('aria-hidden') === 'true') return ''
    return [...n.childNodes].map(walk).join(' ')
  }
  return walk(root)
}

const STATUSES: readonly CloudStatus[] = [
  'working',
  'blocked',
  'review-ready',
  'completed',
  'failed',
]

const WORDS: Record<CloudStatus, string> = {
  working: 'working',
  blocked: 'blocked',
  'review-ready': 'review ready',
  completed: 'completed',
  failed: 'failed',
}

beforeEach(() => {
  resetFlow()
})

describe('CloudNode, normal look', () => {
  it('shows only its title and one status badge; "cloud" and the model are spoken, not drawn', () => {
    renderNode(node({ model: 'model-x', status: 'blocked' }))
    const words = visibleText(ring()).split(/\s+/).filter(Boolean).join(' ')
    expect(words).toBe('Repo director blocked')
    expect(ring()).toHaveAccessibleName(/\bcloud\b/)
    expect(ring()).toHaveAccessibleName(/model-x/)
  })

  it('is a button named by its title, marked cloud, with its status', () => {
    renderNode(node({ status: 'review-ready' }))
    const named = screen.getByRole('button', { name: /Repo director/ })
    expect(named).toHaveAccessibleName(/\bcloud\b/)
    expect(named).toHaveAccessibleName(/review ready/)
  })

  it('shows the model when the roster gives one, and nothing for it otherwise', () => {
    const { unmount } = renderNode(node({ model: 'model-x' }))
    expect(ring()).toHaveAccessibleName(/model-x/)
    unmount()
    renderNode(node())
    expect(ring()).not.toHaveAccessibleName(/null|undefined/)
  })

  it('has no context gauge and no cost', () => {
    renderNode(node())
    expect(document.querySelector('[role="meter"]')).toBeNull()
    expect(ring()).not.toHaveTextContent('$')
    expect(ring()).not.toHaveTextContent('%')
  })

  it('names every status in words', () => {
    for (const status of STATUSES) {
      const { unmount } = renderNode(node({ status }))
      expect(ring()).toHaveAccessibleName(new RegExp(WORDS[status]))
      unmount()
    }
  })

  it('colours each of the five statuses differently, failed in the destructive colour', () => {
    const looks = STATUSES.map((status) => {
      const { unmount } = renderNode(node({ status }))
      const badge = screen.getByText(WORDS[status])
      const look = badge.className
      if (status === 'failed') expect(look).toMatch(/\bbg-destructive\b/)
      if (status === 'working') expect(look).toMatch(/\bbg-success\b/)
      if (status === 'blocked') expect(look).toMatch(/\bbg-warning\b/)
      unmount()
      return look
    })
    expect(new Set(looks).size).toBe(STATUSES.length)
  })

  it('marks a blocked session as needing the user on the ring', () => {
    renderNode(node({ status: 'blocked' }))
    expect(ring()).toHaveAttribute('data-state', 'needs-you')
  })

  it('draws the top-level session at the root size and the rest at the default size', () => {
    const { unmount } = renderNode(node())
    expect(ring()).toHaveAttribute('data-size', 'root')
    unmount()
    renderNode(node({ depth: 2 }))
    expect(ring()).toHaveAttribute('data-size', 'default')
  })

  it('has a box the size of its disc, so the layout and the drawing agree', () => {
    const { container } = renderNode(node({ depth: 1 }))
    const box = container.firstElementChild as HTMLElement
    expect(box.style.width).toBe(`${nodeSizePx(1, false)}px`)
    expect(box.style.height).toBe(`${nodeSizePx(1, false)}px`)
  })

  it('hides its connection handles', () => {
    renderNode(node())
    for (const h of screen.getAllByTestId(/^handle-/))
      expect(h).toHaveAttribute('data-connectable', 'false')
  })
})

describe('CloudNode, dense look', () => {
  it('is a dot of its depth size, still named by title, cloud and status', () => {
    renderNode(node({ depth: 3, status: 'failed' }), true)
    expect(ring()).toHaveAttribute('data-size', 'dense')
    expect(ring().style.width).toBe(`${nodeSizePx(3, true)}px`)
    expect(ring()).toHaveAccessibleName(/Repo director/)
    expect(ring()).toHaveAccessibleName(/\bcloud\b/)
    expect(ring()).toHaveAccessibleName(/failed/)
  })

  const label = () => document.querySelector<HTMLElement>('span[aria-hidden="true"].absolute')

  it('follows the local dense rule: a root always, a hub from the all-labels zoom, a leaf never', () => {
    const below = DENSE_ALL_LABELS_ZOOM - 0.01
    const cases: [CloudNodeT, number, number, boolean][] = [
      [node({ depth: 0 }), 0, 0.2, true],
      [node({ depth: 2 }), HUB_CHILD_COUNT, DENSE_ALL_LABELS_ZOOM, true],
      [node({ depth: 2 }), HUB_CHILD_COUNT, below, false],
      [node({ depth: 2, status: 'blocked' }), 0, 2, false],
      [node({ depth: 2 }), 0, 2, false],
    ]
    for (const [n, children, zoom, labelled] of cases) {
      setZoom(zoom)
      const { unmount } = renderNode(n, true, children)
      if (labelled) expect(label()).toHaveTextContent('Repo director')
      else expect(label()).toBeNull()
      unmount()
    }
  })

  it('says "blocked" under a named blocked session, and nothing extra otherwise', () => {
    const { unmount } = renderNode(node({ status: 'blocked' }), true)
    expect(label()).toHaveTextContent('blocked')
    unmount()
    renderNode(node(), true)
    expect(label()).not.toHaveTextContent('blocked')
  })

  it('draws the label at the gap and line height the layout counts', () => {
    renderNode(node(), true)
    expect(label()?.style.marginTop).toBe(`${LABEL_GAP_PX}px`)
    expect(label()?.style.lineHeight).toBe(String(LABEL_LINE_HEIGHT))
  })

  it("scales a root's label up when zoomed out so it stays legible", () => {
    setZoom(0.25)
    renderNode(node(), true)
    expect(label()?.style.fontSize).toBe(`${LABEL_FONT_PX}px`)
    expect(label()?.style.transform).toBe(`scale(${MIN_LABEL_SCREEN_PX / (LABEL_FONT_PX * 0.25)})`)
  })

  it("never scales a hub's label: it only shows once the label is legible at its own size", () => {
    setZoom(DENSE_ALL_LABELS_ZOOM)
    renderNode(node({ depth: 2 }), true, HUB_CHILD_COUNT)
    expect(label()?.style.transform).toBe('scale(1)')
  })
})
