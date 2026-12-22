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
  type NodeTypes,
} from '@xyflow/react'
import { useState } from 'react'
import { openUrl } from '../../api'
import type { CloudIsland } from '../types'
import {
  CLUSTER_PAD_PX,
  ClusterNode,
  FIT_FRAME_PADDING,
  MAX_ZOOM,
  MIN_ZOOM,
  TAP_ZOOM_MARGIN,
} from './AgentWeb'
import { CloudNode, type CloudFlowNode } from './CloudNode'
import { asIsland, cloudLayoutKey } from './cloudLayout'
import { layoutWeb, type IslandLayout, type Point } from './layout'
import { viewAnimationMs } from './motion'
import {
  BLOCKED_TAG,
  childCounts,
  isDense,
  isRootOrHub,
  isTappable,
  MIN_TAP_PX,
  nodeKey,
  nodeSizePx,
} from './rules'
import { useAutoFit } from './useAutoFit'

type ClusterFlowNode = Node<{ label: string }, 'cluster'>
type WebNode = CloudFlowNode | ClusterFlowNode

const NODE_TYPES: NodeTypes = { cloud: CloudNode, cluster: ClusterNode }

const NODE_ORIGIN: [number, number] = [0.5, 0.5]

const clusterId = (sessionId: string): string => `cloud-cluster:${sessionId.length}:${sessionId}`

const countOf = (islands: readonly CloudIsland[]): number =>
  islands.reduce((n, i) => n + i.nodes.length, 0)

/**
 * Every node, cluster targets first so they sit behind. Positions come from `layout` when given;
 * otherwise each node keeps its current one.
 */
const buildNodes = (
  islands: readonly CloudIsland[],
  dense: boolean,
  current: readonly WebNode[],
  layout: readonly IslandLayout[] | null,
): WebNode[] => {
  const old = new Map(current.map((n) => [n.id, n]))
  const clusters: ClusterFlowNode[] = []
  const sessions: CloudFlowNode[] = []
  islands.forEach((island, i) => {
    const counts = childCounts(asIsland(island))
    const root = island.nodes.find((n) => n.depth === 0) ?? island.nodes[0]
    const id = clusterId(island.sessionId)
    const placed = layout?.[i]
    if (root) {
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
        data: { label: root.title },
        draggable: false,
        selectable: false,
        focusable: false,
        zIndex: -1,
      } as ClusterFlowNode)
    }
    island.nodes.forEach((node) => {
      const key = nodeKey(island.sessionId, node.id)
      const kept = old.get(key)
      const childCount = counts.get(node.id) as number
      sessions.push({
        ...kept,
        id: key,
        type: 'cloud',
        position: placed?.positions.get(key) ?? (kept?.position as Point),
        data: { node, dense, childCount },
        focusable: false,
        // As in the local web: a dense root's or hub's name hangs below its disc; lift it.
        zIndex: dense && isRootOrHub(node.depth, childCount) ? 1 : 0,
      } as CloudFlowNode)
    })
  })
  return [...clusters, ...sessions]
}

const buildEdges = (islands: readonly CloudIsland[]): Edge[] =>
  islands.flatMap((island) => {
    const ids = new Set(island.nodes.map((n) => n.id))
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
          // Decorative: the web's meaning is in the nodes.
          domAttributes: { 'aria-hidden': true },
        }
      })
  })

interface WebState {
  readonly islands: readonly CloudIsland[]
  readonly key: string
  /** The look this layout was made in; a flip starts afresh (survivors keep places within a look). */
  readonly dense: boolean
  readonly nodes: WebNode[]
  readonly edges: Edge[]
  /** Frames every cluster target; a new object exactly when the layout changed. */
  readonly fit: { readonly nodes: { id: string }[]; readonly padding: typeof FIT_FRAME_PADDING }
}

const lay = (
  islands: readonly CloudIsland[],
  current: readonly WebNode[],
  last: boolean | null,
): WebState => {
  const dense = isDense(countOf(islands))
  // Positions settled in the other look carry its spacing; only the same look's are kept.
  const previous = new Map<string, Point>(
    last === dense ? current.filter((n) => n.type === 'cloud').map((n) => [n.id, n.position]) : [],
  )
  const layout = layoutWeb(islands.map(asIsland), { previous, dense, tag: BLOCKED_TAG })
  const nodes = buildNodes(islands, dense, current, layout)
  return {
    islands,
    key: cloudLayoutKey(islands, dense),
    dense,
    nodes,
    edges: buildEdges(islands),
    fit: {
      nodes: nodes.filter((n) => n.type === 'cluster').map((n) => ({ id: n.id })),
      padding: FIT_FRAME_PADDING,
    },
  }
}

function Web({ islands }: { islands: readonly CloudIsland[] }) {
  const { fitView, getZoom, setCenter } = useReactFlow()
  const [state, setState] = useState<WebState>(() => lay(islands, [], null))
  const [failed, setFailed] = useState(false)
  const { onMoveStart, onMove, stop, refit } = useAutoFit(state.fit)

  // A new roster: refresh node data; lay out again only when the shape changed.
  if (state.islands !== islands) {
    const dense = isDense(countOf(islands))
    setState(
      cloudLayoutKey(islands, dense) === state.key
        ? { ...state, islands, nodes: buildNodes(islands, dense, state.nodes, null) }
        : lay(islands, state.nodes, state.dense),
    )
  }

  const onNodesChange = (changes: NodeChangeset<WebNode>) =>
    setState((s) => ({ ...s, nodes: changes.applyTo(s.nodes) }))

  const onNodeClick: NodeMouseHandler<WebNode> = (_event, node) => {
    if (node.type === 'cluster') {
      stop()
      void fitView({
        nodes: [{ id: node.id }],
        padding: FIT_FRAME_PADDING,
        duration: viewAnimationMs(),
      })
      return
    }
    const { node: session, dense } = node.data
    // A session with no page is not tappable: no open, and no zoom toward a tap it can't take.
    const { url } = session
    if (url === null) return
    const size = nodeSizePx(session.depth, dense)
    if (!isTappable(size, getZoom())) {
      stop()
      void setCenter(node.position.x, node.position.y, {
        zoom: (MIN_TAP_PX / size) * TAP_ZOOM_MARGIN,
        duration: viewAnimationMs(),
      })
      return
    }
    openUrl(url).then(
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
      onNodeDragStart={stop}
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
      // See useAutoFit's onMoveStart note: the press itself must start the pan.
      paneDragThreshold={0}
      fitView
      // Stable between layouts, so React Flow's prop sync never swaps out a queued auto-fit.
      fitViewOptions={state.fit}
      proOptions={{ hideAttribution: true }}
      className="[--xy-background-color:transparent] [--xy-edge-stroke:theme(colors.muted.foreground/50%)]"
    >
      <Panel position="top-right">
        <Button type="button" variant="outline" size="touch" onClick={refit}>
          Re-fit
        </Button>
      </Panel>
      {failed && (
        <Panel position="bottom-left">
          <p
            role="alert"
            className="rounded-lg border border-border bg-surface px-4 py-2 text-xl text-destructive-text"
          >
            Could not open that page
          </p>
        </Panel>
      )}
    </ReactFlow>
  )
}

/** The cloud company's web: one React Flow over every roster island, with its own fit state. */
export function CloudWeb({ islands }: { islands: readonly CloudIsland[] }) {
  return (
    <ReactFlowProvider>
      <Web islands={islands} />
    </ReactFlowProvider>
  )
}
