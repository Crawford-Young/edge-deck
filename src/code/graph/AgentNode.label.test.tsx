import type { NodeProps } from '@xyflow/react'
import { render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetFlow, setZoom } from '../../../tests/xyflow-mock'
import type { GraphAgent } from '../types'
import { AgentNode, type AgentFlowNode, type AgentNodeData } from './AgentNode'
import {
  DENSE_HUB_LABEL_MAX_PX,
  DENSE_ROOT_LABEL_MAX_PX,
  HUB_CHILD_COUNT,
  LABEL_GAP_PX,
  LABEL_LINE_HEIGHT,
} from './rules'

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@xyflow/react')>()),
  ...(await import('../../../tests/xyflow-mock')),
}))

afterEach(resetFlow)

const root: GraphAgent = {
  id: 1,
  parent: null,
  kind: 'orchestrator',
  role: 'labelrole',
  chargeKey: null,
  name: null,
  state: 'working',
  costUsd: null,
  contextPct: null,
  depth: 0,
  focus: null,
}

/** A synthetic name far wider than any label may draw. */
const LONG = 'labelrole_with_a_very_long_synthetic_name_that_runs_on_and_on'

const renderDense = (
  role = 'labelrole',
  state: GraphAgent['state'] = 'working',
  depth = 0,
  childCount = 0,
) => {
  const data: AgentNodeData = { agent: { ...root, role, state, depth }, dense: true, childCount }
  return render(<AgentNode {...({ id: 'k', data } as unknown as NodeProps<AgentFlowNode>)} />)
}

/** The visible label wrapper: the aria-hidden element carrying the role text. */
const label = (container: HTMLElement): HTMLElement => {
  const found = [...container.querySelectorAll<HTMLElement>('[aria-hidden="true"]')].find((el) =>
    el.textContent.includes('labelrole'),
  )
  if (!found) throw new Error('no label')
  return found
}

/** The scale factor on the label or any element inside it; 1 when none is set. */
const appliedScale = (el: HTMLElement): number => {
  for (const node of [el, ...el.querySelectorAll<HTMLElement>('[style]')]) {
    const m = /scale\(\s*([\d.]+)/.exec(node.style.transform)
    if (m) return Number(m[1])
  }
  return 1
}

describe('AgentNode dense label minimum size', () => {
  it('scales the label up at a low zoom so it is 16px on screen', () => {
    setZoom(0.2)
    const { container } = renderDense()
    expect(appliedScale(label(container))).toBeCloseTo(16 / (18 * 0.2), 4)
  })

  it('scales from the top centre so the label stays under its disc', () => {
    setZoom(0.2)
    const { container } = renderDense()
    const el = label(container)
    const scaled = [el, ...el.querySelectorAll<HTMLElement>('[style]')].find((n) =>
      /scale/.test(n.style.transform),
    )
    expect(scaled?.style.transformOrigin).toMatch(/^(top center|center top|50% 0(%|px)?|50% top)$/)
  })

  it('draws the label font at 18px', () => {
    setZoom(0.2)
    const { container } = renderDense()
    const el = label(container)
    const sized = [el, ...el.querySelectorAll<HTMLElement>('[style]')].some(
      (n) => n.style.fontSize === '18px',
    )
    expect(sized).toBe(true)
  })

  it("sets the gap and line height that layout's dense label footprint counts on", () => {
    setZoom(0.2)
    const el = label(renderDense().container)
    expect(el.style.marginTop).toBe(`${LABEL_GAP_PX}px`)
    expect(el.style.lineHeight).toBe(String(LABEL_LINE_HEIGHT))
  })

  it.each([0.2, 1 / 3, 0.5, 1, 2])(
    'ellipsises a long root name within DENSE_ROOT_LABEL_MAX_PX flow px, scale included, at zoom %f',
    (zoom) => {
      setZoom(zoom)
      const el = label(renderDense(LONG).container)
      const name = [...el.children].find((c) => c.textContent === LONG) as HTMLElement
      // Its room is the cap: from the floor in it fills the room, below it never passes the cap.
      expect(Number.parseFloat(name.style.maxWidth) * appliedScale(el)).toBeCloseTo(
        DENSE_ROOT_LABEL_MAX_PX,
        6,
      )
      expect(name).toHaveClass('truncate')
    },
  )

  it.each([8 / 9, 1, 2])(
    'ellipsises a long hub name at DENSE_HUB_LABEL_MAX_PX flow px wide at zoom %f',
    (zoom) => {
      setZoom(zoom)
      const el = label(renderDense(LONG, 'working', 2, HUB_CHILD_COUNT).container)
      const name = [...el.children].find((c) => c.textContent === LONG) as HTMLElement
      expect(appliedScale(el)).toBe(1)
      expect(Number.parseFloat(name.style.maxWidth)).toBeCloseTo(DENSE_HUB_LABEL_MAX_PX, 6)
      expect(name).toHaveClass('truncate')
    },
  )

  it.each([
    // [zoom, flow px the lines may take]: a needs-you root named "labelrole" (103.5px bound)
    // reserves "needs you" (117px bound) at 8/3 scale, capped at 288, at every zoom.
    [0.2, 288],
    [1 / 3, 288],
    [1, 288],
  ])('caps the "needs you" line with the name at zoom %f (%f flow px)', (zoom, flow) => {
    setZoom(zoom)
    const el = label(renderDense('labelrole', 'needs_you').container)
    const [name, tag] = [...el.children] as HTMLElement[]
    expect(tag).toHaveTextContent('needs you')
    for (const line of [name, tag] as HTMLElement[]) {
      expect(line).toHaveClass('truncate')
      expect(Number.parseFloat(line.style.maxWidth) * appliedScale(el)).toBeCloseTo(flow, 6)
    }
  })

  it.each(['working', 'needs_you'] as const)(
    'sizes a short hub name to the "needs you" line it always reserves, not the cap (%s)',
    (state) => {
      setZoom(1)
      // "ab" bounds at 27px, "needs you" at 117: the room is 117, under the hub cap of 160.
      const { container } = renderDense('ab', state, 2, HUB_CHILD_COUNT)
      const line = [...container.querySelectorAll<HTMLElement>('.truncate')].find(
        (n) => n.textContent === 'ab',
      ) as HTMLElement
      expect(Number.parseFloat(line.style.maxWidth)).toBeCloseTo(117, 6)
    },
  )

  it.each([0.2, 1 / 3, 1, 2])(
    'hangs a needs-you label LABEL_GAP_PX clear of the halo at zoom %f',
    (zoom) => {
      setZoom(zoom)
      const { container } = renderDense('labelrole', 'needs_you')
      const ring = container.querySelector<HTMLElement>('[data-size]') as HTMLElement
      const halo = Number.parseFloat(ring.style.getPropertyValue('--agent-node-halo'))
      // The library draws the halo's ring one width off the disc, so it reaches two widths out.
      const reach = 2 * halo
      expect(Number.parseFloat(label(container).style.marginTop) - reach).toBeCloseTo(
        LABEL_GAP_PX,
        6,
      )
    },
  )

  it.each([0.9, 1, 2])('applies no enlargement at zoom %f', (zoom) => {
    setZoom(zoom)
    const { container } = renderDense()
    expect(appliedScale(label(container))).toBe(1)
  })
})
