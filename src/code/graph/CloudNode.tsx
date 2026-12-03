import { AgentNodeRing, Badge, type AgentNodeState, type BadgeProps } from '@crawfordyoung/ui'
import { Handle, Position, useStore, type Node, type NodeProps } from '@xyflow/react'
import type { CloudNode as CloudSession, CloudStatus } from '../types'
import { asAgent } from './cloudLayout'
import { LABEL_FONT_PX, isLabelled, labelScale, nodeSizePx } from './rules'

export type CloudNodeData = { node: CloudSession; dense: boolean; childCount: number }

export type CloudFlowNode = Node<CloudNodeData, 'cloud'>

const RING_STATE: Record<CloudStatus, AgentNodeState> = {
  working: 'working',
  blocked: 'needs-you',
  'review-ready': 'idle',
  completed: 'done',
  failed: 'done',
}

/** The status in words and its colour: each of the five reads apart at a glance. */
const STATUS: Record<CloudStatus, { words: string; variant: BadgeProps['variant'] }> = {
  working: { words: 'working', variant: 'success' },
  blocked: { words: 'blocked', variant: 'warning' },
  'review-ready': { words: 'review ready', variant: 'default' },
  completed: { words: 'completed', variant: 'secondary' },
  failed: { words: 'failed', variant: 'destructive' },
}

// Both ends sit on the disc's centre, hidden, so a straight edge runs centre to centre.
const HANDLE_STYLE = { top: '50%' }

/**
 * One cloud session as a React Flow node: the library ring, marked "cloud", its status a coloured
 * badge. The box is the disc, as for a local agent, so the shared layout places it.
 */
export function CloudNode({ data }: NodeProps<CloudFlowNode>) {
  const { node, dense, childCount } = data
  const labelled = dense && isLabelled(asAgent(node, null), childCount, dense)
  const scale = useStore((s) => (labelled ? labelScale(s.transform[2]) : 1))
  const size = nodeSizePx(node.depth, dense)
  const { words, variant } = STATUS[node.status]
  const ring = {
    name: node.title,
    state: RING_STATE[node.status],
    // The whole tab is cloud, so "cloud" and the model are spoken only: drawn, a title and one
    // badge stay legible at a whole-web fit.
    stateLabel: (
      <>
        <Badge asChild variant={variant} className="text-[18px]">
          <span>{words}</span>
        </Badge>
        <span className="sr-only">, cloud{node.model === null ? '' : `, ${node.model}`}</span>
      </>
    ),
  }
  return (
    <div className="relative flex items-start justify-center" style={{ width: size, height: size }}>
      <Handle
        type="target"
        position={Position.Top}
        isConnectable={false}
        className="invisible"
        style={HANDLE_STYLE}
      />
      {dense ? (
        <AgentNodeRing {...ring} size="dense" style={{ width: size, height: size }} />
      ) : (
        <AgentNodeRing {...ring} size={node.depth === 0 ? 'root' : 'default'} />
      )}
      {labelled && (
        <span
          aria-hidden="true"
          className="absolute top-full mt-1 flex flex-col items-center font-semibold whitespace-nowrap text-foreground"
          style={{
            fontSize: LABEL_FONT_PX,
            transform: `scale(${scale})`,
            transformOrigin: 'top center',
          }}
        >
          <span>{node.title}</span>
          {node.status === 'blocked' && <span className="text-warning">blocked</span>}
        </span>
      )}
      <Handle
        type="source"
        position={Position.Top}
        isConnectable={false}
        className="invisible"
        style={HANDLE_STYLE}
      />
    </div>
  )
}
