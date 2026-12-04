import { Button } from '@crawfordyoung/ui'
import {
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeChangeset,
  type NodeMouseHandler,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react'
import { useEffect, useRef, useState } from 'react'
import { focusTerminal } from '../../api'
import type { Island } from '../types'
import { AgentNode, type AgentFlowNode } from './AgentNode'
import { layoutKey, layoutWeb, type IslandLayout, type Point } from './layout'
import {
  agentLabel,
  childCounts,
  DENSE_MIN_NODE_PX,
  isDense,
  isRootOrHub,
  isTapJitter,
  isTappable,
  MIN_TAP_PX,
  nodeKey,
  nodeSizePx,
  webCounts,
} from './rules'

/** Space between an island's layout bounds and its cluster target's edge, px. */
export const CLUSTER_PAD_PX = 48
/** A too-small tap zooms this much past the size at which the node becomes tappable. */
export const TAP_ZOOM_MARGIN = 1.1
/** Fit, cluster and tap-zoom animation length, ms. */
export const VIEW_ANIMATION_MS = 300
/** React Flow 12's fitView padding: the frame is 1/(1 + this) of the view. */
const XYFLOW_FIT_PADDING = 0.1
/**
 * Room fitView leaves on each side of what it frames, as a share of the view: the frame fills
 * 1/1.1 of it (React Flow 12's padding 0.1; from 13 a bare number is pixels).
 */
export const FIT_PADDING = `${(100 * XYFLOW_FIT_PADDING) / (2 * (1 + XYFLOW_FIT_PADDING))}%`
/** Far enough out to frame a large run. */
export const MIN_ZOOM = 0.1
/** The Re-fit button's size in the canvas's top-right corner, screen px. */
export const REFIT_PANEL_PX = 96
/** React Flow's margin around a Panel (`.react-flow__panel`, @xyflow/react dist/base.css). */
const PANEL_MARGIN_PX = 15
/** Clear space between the framed content and the Re-fit button's bottom edge, screen px. */
const REFIT_GAP_PX = 16

/**
 * Every fit keeps its content below the Re-fit corner. The islands run side by side (wrapped into
 * rows in a many-island dense web), so the web is usually wider than the canvas and the vertical
 * slack absorbs this reserve without zooming out; the other sides keep the share-of-view padding.
 */
export const FIT_FRAME_PADDING = {
  top: `${REFIT_PANEL_PX + PANEL_MARGIN_PX + REFIT_GAP_PX}px`,
  right: FIT_PADDING,
  bottom: FIT_PADDING,
  left: FIT_PADDING,
} as const

/** Where a one-pointer press sits on screen; null for a wheel or a multi-touch, which are never taps. */
const pointOf = (event: MouseEvent | TouchEvent): Point | null => {
  if ('touches' in event) {
    const [only, ...rest] = Array.from(event.touches)
    return only && rest.length === 0 ? { x: only.clientX, y: only.clientY } : null
  }
  return event.type === 'wheel' ? null : { x: event.clientX, y: event.clientY }
}

type ClusterNodeData = Readonly<{ label: string }>
type ClusterFlowNode = Node<ClusterNodeData, 'cluster'>
type WebNode = AgentFlowNode | ClusterFlowNode

/** An island's tap target behind its nodes: tapping it frames that island. */
export function ClusterNode({ data }: NodeProps<ClusterFlowNode>) {
  return (
    <button
      type="button"
      aria-label={`Zoom to cluster ${data.label}`}
      className="size-full rounded-3xl border border-border bg-surface-raised/30"
    />
  )
}

const NODE_TYPES: NodeTypes = { agent: AgentNode, cluster: ClusterNode }

const NODE_ORIGIN: [number, number] = [0.5, 0.5]

// The smallest dense node, zoomed to tappable, still fits under the ceiling.
export const MAX_ZOOM = (MIN_TAP_PX / DENSE_MIN_NODE_PX) * TAP_ZOOM_MARGIN

const clusterId = (sessionId: string): string => `cluster:${sessionId.length}:${sessionId}`

const clusterLabel = (island: Island): string | null => {
  const root = island.agents.find((a) => a.depth === 0) ?? island.agents[0]
  if (!root) return null
  return root.chargeKey === null ? agentLabel(root) : `${agentLabel(root)}, ${root.chargeKey}`
}

/**
 * Every node, cluster targets first so they sit behind. Positions come from
 * `layout` when given; otherwise each node keeps its current one.
 */
const buildNodes = (
  islands: readonly Island[],
  dense: boolean,
  current: readonly WebNode[],
  layout: readonly IslandLayout[] | null,
): WebNode[] => {
  const old = new Map(current.map((n) => [n.id, n]))
  const clusters: ClusterFlowNode[] = []
  const agents: AgentFlowNode[] = []
  islands.forEach((island, i) => {
    const counts = childCounts(island)
    const label = clusterLabel(island)
    const id = clusterId(island.sessionId)
    const placed = layout?.[i]
    if (label !== null) {
      const box = placed && {
        position: {
          x: placed.bounds.x + placed.bounds.width / 2,
          y: placed.bounds.y + placed.bounds.height / 2,
        },
        width: placed.bounds.width + CLUSTER_PAD_PX * 2,
        height: placed.bounds.height + CLUSTER_PAD_PX * 2,
      }
      clusters.push({
        ...old.get(id),
        ...box,
        id,
        type: 'cluster',
        data: { label },
        draggable: false,
        selectable: false,
        focusable: false,
        zIndex: -1,
      } as ClusterFlowNode)
    }
    island.agents.forEach((agent) => {
      const key = nodeKey(island.sessionId, agent.id)
      const kept = old.get(key)
      const position = placed?.positions.get(key) ?? (kept?.position as Point)
      const childCount = counts.get(agent.id) as number
      agents.push({
        ...kept,
        id: key,
        type: 'agent',
        position,
        data: { agent, dense, childCount },
        focusable: false,
        // A dense root's or hub's name hangs below its disc; lift it over neighbouring discs.
        zIndex: dense && isRootOrHub(agent.depth, childCount) ? 1 : 0,
      } as AgentFlowNode)
    })
  })
  return [...clusters, ...agents]
}

const buildEdges = (islands: readonly Island[]): Edge[] =>
  islands.flatMap((island) => {
    const ids = new Set(island.agents.map((a) => a.id))
    return island.edges
      .filter((e) => ids.has(e.parent) && ids.has(e.child))
      .map((e) => {
        const source = nodeKey(island.sessionId, e.parent)
        const target = nodeKey(island.sessionId, e.child)
        return {
          id: `${source}->${target}`,
          source,
          target,
          type: 'straight',
          focusable: false,
          selectable: false,
          deletable: false,
          // Decorative: the web's meaning is in the nodes, not "Edge from a to b" images.
          domAttributes: { 'aria-hidden': true },
        }
      })
  })

interface WholeFit {
  readonly nodes: { id: string }[]
  readonly padding: typeof FIT_FRAME_PADDING
}

interface WebState {
  readonly islands: readonly Island[]
  readonly key: string
  /** The look this layout was made in; a flip starts afresh (survivors keep places within a look). */
  readonly dense: boolean
  readonly nodes: WebNode[]
  readonly edges: Edge[]
  /** Frames every cluster target; a new object exactly when the layout changed. */
  readonly fit: WholeFit
}

const lay = (
  islands: readonly Island[],
  current: readonly WebNode[],
  last: boolean | null,
): WebState => {
  const dense = isDense(webCounts(islands).total)
  // Positions settled in the other look carry its spacing; only the same look's are kept.
  const previous = new Map<string, Point>(
    last === dense ? current.filter((n) => n.type === 'agent').map((n) => [n.id, n.position]) : [],
  )
  const layout = layoutWeb(islands, { previous, dense })
  const nodes = buildNodes(islands, dense, current, layout)
  return {
    islands,
    key: layoutKey(islands, dense),
    dense,
    nodes,
    edges: buildEdges(islands),
    fit: {
      nodes: nodes.filter((n) => n.type === 'cluster').map((n) => ({ id: n.id })),
      padding: FIT_FRAME_PADDING,
    },
  }
}

function Web({ islands }: { islands: readonly Island[] }) {
  const { fitView, getZoom, setCenter } = useReactFlow()
  const [state, setState] = useState<WebState>(() => lay(islands, [], null))
  const [failed, setFailed] = useState(false)
  // Auto-fit: on until the user moves the view, back on with Re-fit.
  const autoFit = useRef(true)
  const fitted = useRef(state.fit)

  // A layout change re-frames the web unless the user has moved the view since the last fit.
  // The mount fit is the `fitView` prop, so only later layouts land here.
  useEffect(() => {
    if (fitted.current === state.fit) return
    fitted.current = state.fit
    if (autoFit.current) void fitView({ ...state.fit, duration: VIEW_ANIMATION_MS })
  }, [state.fit, fitView])

  // React Flow hands d3-zoom's source event to onMove: the DOM event (pointer, wheel, touch)
  // for a user gesture, null for fitView / setCenter (@xyflow/system src/xypanzoom/
  // eventhandler.ts, createPanZoomStartHandler / createPanZoomHandler). onMoveStart only records
  // where the press began: with `paneDragThreshold={0}` the pan starts on pointer down before
  // anything moves (a larger threshold would start it, and onMoveStart, on the first move past
  // it), so a still tap would count if it disarmed. onMove fires on every pointer move, so a
  // jittery tap would count too; it disarms once the pointer has travelled TAP_SLOP_PX from the
  // press, or at once for a wheel or a second finger (no tap reading).
  const pressStart = useRef<Point | null>(null)
  const onMoveStart = (event: MouseEvent | TouchEvent | null) => {
    pressStart.current = event === null ? null : pointOf(event)
  }
  const onMove = (event: MouseEvent | TouchEvent | null) => {
    if (event === null) return
    const at = pointOf(event)
    const from = pressStart.current
    if (at === null || from === null || !isTapJitter(from, at)) autoFit.current = false
  }

  // A new snapshot: refresh node data; lay out again only when the shape changed.
  if (state.islands !== islands) {
    const dense = isDense(webCounts(islands).total)
    setState(
      layoutKey(islands, dense) === state.key
        ? { ...state, islands, nodes: buildNodes(islands, dense, state.nodes, null) }
        : lay(islands, state.nodes, state.dense),
    )
  }

  const onNodesChange = (changes: NodeChangeset<WebNode>) =>
    setState((s) => ({ ...s, nodes: changes.applyTo(s.nodes) }))

  const onNodeClick: NodeMouseHandler<WebNode> = (_event, node) => {
    if (node.type === 'cluster') {
      autoFit.current = false
      // The cluster's own box holds its nodes' labels; its members' discs would cut them off.
      void fitView({
        nodes: [{ id: node.id }],
        padding: FIT_FRAME_PADDING,
        duration: VIEW_ANIMATION_MS,
      })
      return
    }
    const { agent, dense } = node.data
    const size = nodeSizePx(agent.depth, dense)
    if (!isTappable(size, getZoom())) {
      autoFit.current = false
      void setCenter(node.position.x, node.position.y, {
        zoom: (MIN_TAP_PX / size) * TAP_ZOOM_MARGIN,
        duration: VIEW_ANIMATION_MS,
      })
      return
    }
    if (agent.focus === null) return
    focusTerminal(agent.focus).then(
      () => setFailed(false),
      () => setFailed(true),
    )
  }

  return (
    <ReactFlow<WebNode>
      nodes={state.nodes}
      edges={state.edges}
      nodeTypes={NODE_TYPES}
      nodeOrigin={NODE_ORIGIN}
      onNodesChange={onNodesChange}
      onNodeClick={onNodeClick}
      onMoveStart={onMoveStart}
      onMove={onMove}
      onNodeDragStart={() => {
        autoFit.current = false
      }}
      nodesConnectable={false}
      nodesFocusable={false}
      disableKeyboardA11y
      edgesFocusable={false}
      edgesReconnectable={false}
      elementsSelectable={false}
      deleteKeyCode={null}
      zoomOnDoubleClick={false}
      minZoom={MIN_ZOOM}
      maxZoom={MAX_ZOOM}
      forceColorMode="dark"
      paneDragThreshold={0}
      fitView
      // Stable between layouts, so React Flow's prop sync never swaps out a queued auto-fit.
      fitViewOptions={state.fit}
      proOptions={{ hideAttribution: true }}
      className="[--xy-background-color:transparent] [--xy-edge-stroke:theme(colors.muted.foreground/50%)]"
    >
      <Panel position="top-right">
        <Button
          type="button"
          variant="outline"
          size="touch"
          onClick={() => {
            autoFit.current = true
            void fitView({ ...state.fit, duration: VIEW_ANIMATION_MS })
          }}
        >
          Re-fit
        </Button>
      </Panel>
      {failed && (
        <Panel position="bottom-left">
          <p
            role="alert"
            className="rounded-lg border border-border bg-surface px-4 py-2 text-xl text-destructive"
          >
            Could not bring that terminal forward
          </p>
        </Panel>
      )}
    </ReactFlow>
  )
}

/** The live agent web: one React Flow over every island. */
export function AgentWeb({ islands }: { islands: readonly Island[] }) {
  return (
    <ReactFlowProvider>
      <Web islands={islands} />
    </ReactFlowProvider>
  )
}
