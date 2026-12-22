// Re-render cost against React Flow's real store: a dense node subscribes to a
// label decision, not to the viewport, so panning and zooming re-render it
// only when its decision flips at DENSE_ALL_LABELS_ZOOM.
import type { NodeProps } from '@xyflow/react'
import { ReactFlowProvider, useReactFlowStoreApi } from '@xyflow/react'
import { act, render } from '@testing-library/react'
import { Profiler, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import type { GraphAgent } from '../types'
import { AgentNode, type AgentFlowNode, type AgentNodeData } from './AgentNode'
import { DENSE_ALL_LABELS_ZOOM, HUB_CHILD_COUNT, MIN_DENSE_FIT_ZOOM } from './rules'

/** A non-root agent: a hub or a leaf by the child count it is mounted with. */
const member: GraphAgent = {
  id: 7,
  parent: 1,
  kind: 'subagent',
  role: 'zoomrole',
  chargeKey: null,
  name: null,
  state: 'working',
  costUsd: null,
  contextPct: null,
  depth: 3,
  focus: { pid: 1, sessionId: 'uuid-1', title: 't1', kind: 'interactive' },
}

/** The visible label hung under the disc (the aria-hidden element outside the ring), if any. */
const label = (container: HTMLElement): Element | null =>
  [...container.querySelectorAll('[aria-hidden="true"]')].find((el) => !el.closest('button')) ??
  null

type SetTransform = (x: number, y: number, zoom: number) => void

/** Hands the test a way to move the real store's viewport. */
function Viewport({ onReady }: { onReady: (set: SetTransform) => void }): ReactNode {
  const { viewportStore } = useReactFlowStoreApi()
  onReady((x, y, zoom) => {
    viewportStore.setState({ transform: [x, y, zoom] })
  })
  return null
}

const mount = (agent: GraphAgent, childCount: number) => {
  let renders = 0
  let move: SetTransform = () => undefined
  const data: AgentNodeData = { agent, dense: true, childCount }
  const props = { id: 'k', data } as unknown as NodeProps<AgentFlowNode>
  const view = render(
    <ReactFlowProvider>
      <Viewport
        onReady={(set) => {
          move = set
        }}
      />
      <Profiler id="node" onRender={() => (renders += 1)}>
        <AgentNode {...props} />
      </Profiler>
    </ReactFlowProvider>,
  )
  return {
    view,
    renders: () => renders,
    at: (x: number, y: number, zoom: number) => {
      act(() => move(x, y, zoom))
    },
  }
}

describe('AgentNode re-renders against the real flow store', () => {
  it('a hub does not re-render on a pan or on a zoom that keeps its label decision', () => {
    const node = mount(member, HUB_CHILD_COUNT)
    node.at(0, 0, MIN_DENSE_FIT_ZOOM)
    const settled = node.renders()
    node.at(120, -40, MIN_DENSE_FIT_ZOOM)
    node.at(300, 80, 0.5)
    node.at(-50, 10, DENSE_ALL_LABELS_ZOOM - 0.01)
    expect(node.renders()).toBe(settled)
    expect(label(node.view.container)).toBeNull()
  })

  it('a hub re-renders once when the zoom crosses the threshold, then not while panning', () => {
    const node = mount(member, HUB_CHILD_COUNT)
    node.at(0, 0, MIN_DENSE_FIT_ZOOM)
    const settled = node.renders()
    node.at(0, 0, DENSE_ALL_LABELS_ZOOM)
    expect(node.renders()).toBe(settled + 1)
    expect(label(node.view.container)?.textContent).toMatch(/zoomrole/)
    node.at(200, 200, 1.5)
    node.at(-200, 0, 2)
    expect(node.renders()).toBe(settled + 1)
  })

  it('a leaf never re-renders on a pan or zoom, the threshold crossing included', () => {
    const node = mount(member, 0)
    node.at(0, 0, MIN_DENSE_FIT_ZOOM)
    const settled = node.renders()
    node.at(120, -40, 0.5)
    node.at(0, 0, DENSE_ALL_LABELS_ZOOM)
    node.at(-200, 0, 2)
    expect(node.renders()).toBe(settled)
    expect(label(node.view.container)).toBeNull()
  })
})
