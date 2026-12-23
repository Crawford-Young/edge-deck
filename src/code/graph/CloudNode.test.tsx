import type { NodeProps } from '@xyflow/react'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetFlow, setZoom } from '../../../tests/xyflow-mock'
import { expectColourHeld } from '../../../tests/badge'
import type { CloudNode as CloudNodeT, CloudStatus } from '../types'
import { MAX_ZOOM, MIN_ZOOM } from './AgentWeb'
import { CloudNode, type CloudFlowNode, type CloudNodeData } from './CloudNode'
import { LABEL_SIDE_PX } from './layout'
import {
  DENSE_ALL_LABELS_ZOOM,
  DENSE_ROOT_LABEL_MAX_PX,
  HALO_SCREEN_PX,
  HUB_CHILD_COUNT,
  LABEL_FONT_PX,
  LABEL_GAP_PX,
  LABEL_LINE_HEIGHT,
  MIN_LABEL_SCREEN_PX,
  RING_GAP_PX,
  haloReachPx,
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

const PAGE = 'https://claude.ai/code/session_placeholder'

/** The library ring: a button when the session opens a page, else a plain group. */
const ring = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('[data-size]')
  if (!el) throw new Error('no ring')
  return el
}

/** The needs-you halo's on-screen width at `zoom`, or null when the node sets none. */
const haloScreenPx = (zoom: number): number | null => {
  const flowPx = ring().style.getPropertyValue('--agent-node-halo')
  return flowPx === '' ? null : Number.parseFloat(flowPx) * zoom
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
  it.each(STATUSES)('keeps the %s badge colour under the mouse', (status) => {
    renderNode(node({ status, url: PAGE }))
    expectColourHeld(screen.getByText(WORDS[status]))
  })

  it('shows only its title and one status badge; "cloud" and the model are spoken, not drawn', () => {
    renderNode(node({ model: 'model-x', status: 'blocked', url: PAGE }))
    const words = visibleText(ring()).split(/\s+/).filter(Boolean).join(' ')
    expect(words).toBe('Repo director blocked')
    expect(ring()).toHaveAccessibleName(/\bcloud\b/)
    expect(ring()).toHaveAccessibleName(/model-x/)
  })

  it('is a button named by its title, marked cloud, with its status, when it opens a page', () => {
    renderNode(node({ status: 'review-ready', url: PAGE }))
    const named = screen.getByRole('button', { name: /Repo director/ })
    expect(named).toHaveAccessibleName(/\bcloud\b/)
    expect(named).toHaveAccessibleName(/review ready/)
  })

  it.each([false, true])(
    'with no page to open is no button and takes no focus, yet reads the same (dense %s)',
    (dense) => {
      renderNode(node({ status: 'review-ready', model: 'model-x' }), dense)
      expect(screen.queryByRole('button')).toBeNull()
      expect(ring()).not.toHaveAttribute('tabindex')
      expect(ring().tagName).not.toBe('BUTTON')
      // The group's name is the title alone; the rest is read as its text (sr-only included).
      const group = screen.getByRole('group')
      expect(group).toBe(ring())
      expect(group).toHaveTextContent(/Repo director/)
      expect(group).toHaveTextContent(/\bcloud\b/)
      expect(group).toHaveTextContent(/model-x/)
      expect(group).toHaveTextContent(/review ready/)
    },
  )

  it.each([
    ['normal', false],
    ['dense', true],
  ])('with no page to open is a group named by its session title in the %s look', (_, dense) => {
    renderNode(node({ title: 'Sample session', status: 'blocked', model: 'model-x' }), dense)
    expect(screen.getByRole('group', { name: 'Sample session' })).toBe(ring())
  })

  it.each([0.1, 1])('hangs a blocked label clear of the halo at zoom %f', (zoom) => {
    setZoom(zoom)
    renderNode(node({ status: 'blocked', url: PAGE }))
    const extra = parseFloat(ring().style.getPropertyValue('--halo-label-extra'))
    expect(RING_GAP_PX + extra).toBeCloseTo(haloReachPx(zoom) + LABEL_GAP_PX, 5)
  })

  it('applies the label offset as a margin under the ring disc, on a ring with the 8px gap', () => {
    setZoom(0.1)
    renderNode(node({ status: 'blocked', url: PAGE }))
    expect(ring()).toHaveClass('[&>:first-child]:mb-(--halo-label-extra)', 'gap-2')
  })

  it('leaves the ring gap alone for a session that is not blocked', () => {
    renderNode(node({ status: 'working', url: PAGE }))
    expect(ring().style.getPropertyValue('--halo-label-extra')).toBe('')
  })

  it.each([false, true])('with a page to open stays a button (dense %s)', (dense) => {
    renderNode(node({ url: PAGE }), dense)
    expect(ring().tagName).toBe('BUTTON')
    expect(screen.queryByRole('group')).toBeNull()
  })

  it('shows the model when the roster gives one, and nothing for it otherwise', () => {
    const { unmount } = renderNode(node({ model: 'model-x', url: PAGE }))
    expect(ring()).toHaveAccessibleName(/model-x/)
    unmount()
    renderNode(node({ url: PAGE }))
    expect(ring()).not.toHaveAccessibleName(/null|undefined/)
  })

  const LONG_TITLE = 'A synthetic session title long enough to run far past its footprint'

  it.each(STATUSES.flatMap((status) => [0, 2].map((depth) => ({ status, depth }))))(
    'holds a $status name at depth $depth to one line within the footprint width',
    ({ status, depth }) => {
      renderNode(node({ status, depth, title: LONG_TITLE, url: PAGE }))
      expect(ring().querySelector('[data-slot=name]')).toHaveTextContent(LONG_TITLE)
      expect(ring()).toHaveClass(
        '[&_[data-slot=name]]:max-w-(--label-width)',
        '[&_[data-slot=name]]:truncate',
      )
      expect(ring().style.getPropertyValue('--label-width')).toBe(
        `${nodeSizePx(depth, false) + 2 * LABEL_SIDE_PX}px`,
      )
    },
  )

  it.each([
    ['button', PAGE],
    ['group', null],
  ])('names a %s by its whole title, however long', (role, url) => {
    renderNode(node({ title: LONG_TITLE, url }))
    expect(screen.getByRole(role, { name: new RegExp(LONG_TITLE) })).toBe(ring())
  })

  it('has no context gauge and no cost', () => {
    renderNode(node())
    expect(document.querySelector('[role="meter"]')).toBeNull()
    expect(ring()).not.toHaveTextContent('$')
    expect(ring()).not.toHaveTextContent('%')
  })

  it('names every status in words', () => {
    for (const status of STATUSES) {
      const { unmount } = renderNode(node({ status, url: PAGE }))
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

  it.each([false, true])(
    "keeps a blocked session's halo HALO_SCREEN_PX wide on screen from min to max zoom (dense %s)",
    (dense) => {
      for (const zoom of [MIN_ZOOM, 0.5, 1, MAX_ZOOM]) {
        setZoom(zoom)
        const { unmount } = renderNode(node({ status: 'blocked', depth: 2 }), dense)
        expect(haloScreenPx(zoom)).toBeCloseTo(HALO_SCREEN_PX, 9)
        unmount()
      }
    },
  )

  it('sets no halo width on a session that is not blocked', () => {
    setZoom(0.5)
    renderNode(node({ status: 'working' }))
    expect(haloScreenPx(0.5)).toBeNull()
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
    renderNode(node({ depth: 3, status: 'failed', url: PAGE }), true)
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

  it.each([0.2, 1 / 3, 1, 2])(
    'ellipsises a long root title within DENSE_ROOT_LABEL_MAX_PX flow px, scale included, at zoom %f',
    (zoom) => {
      const title = 'A synthetic session title long enough to run far past its island'
      setZoom(zoom)
      renderNode(node({ title }), true)
      const el = label() as HTMLElement
      const name = [...el.children].find((c) => c.textContent === title) as HTMLElement
      const scale = Number(/scale\(([\d.e+-]+)\)/.exec(el.style.transform)?.[1])
      // Its room is the cap: from the floor in it fills the room, below it never passes the cap.
      expect(Number.parseFloat(name.style.maxWidth) * scale).toBeCloseTo(DENSE_ROOT_LABEL_MAX_PX, 6)
      expect(name).toHaveClass('truncate')
    },
  )

  it('caps a blocked root\'s "blocked" line with its title, sized for "blocked"', () => {
    // "ab" is shorter than "blocked" (90px bound): a 240 flow px room, all of it at zoom 1.
    setZoom(1)
    renderNode(node({ title: 'ab', status: 'blocked' }), true)
    const lines = [...(label() as HTMLElement).children] as HTMLElement[]
    expect(lines.map((l) => l.textContent)).toEqual(['ab', 'blocked'])
    for (const line of lines) {
      expect(line).toHaveClass('truncate')
      expect(Number.parseFloat(line.style.maxWidth)).toBeCloseTo(240, 6)
    }
  })

  it('sizes a root\'s title for the "blocked" line it always reserves, blocked or not', () => {
    setZoom(1)
    renderNode(node({ title: 'ab', status: 'working' }), true)
    const [line] = [...(label() as HTMLElement).children] as HTMLElement[]
    expect(line).toHaveTextContent('ab')
    expect(Number.parseFloat((line as HTMLElement).style.maxWidth)).toBeCloseTo(240, 6)
  })

  it.each([0.2, 1 / 3, 1, 2])(
    "hangs a blocked session's label LABEL_GAP_PX clear of its halo at zoom %f",
    (zoom) => {
      setZoom(zoom)
      renderNode(node({ status: 'blocked' }), true)
      // The library draws the halo's ring one width off the disc, so it reaches two widths out.
      const reach = 2 * Number.parseFloat(ring().style.getPropertyValue('--agent-node-halo'))
      expect(Number.parseFloat(label()?.style.marginTop ?? '') - reach).toBeCloseTo(LABEL_GAP_PX, 6)
    },
  )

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

describe('CloudNode, dense, in forced-colors mode', () => {
  it('keeps its disc and halo, as a local agent does', () => {
    renderNode(node({ status: 'blocked' }), true)
    expect(ring()).toHaveClass(
      'forced-colors:[&>[data-slot=dot]]:bg-[color:CanvasText]',
      'forced-colors:data-[state=needs-you]:[&>[data-slot=dot]]:outline-solid',
    )
  })
})
