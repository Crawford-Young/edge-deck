import type { CSSProperties } from 'react'
import { AgentNodeRing, Badge, type AgentNodeState, type BadgeProps } from '@crawfordyoung/ui'
import { Handle, Position, useViewportStore, type Node, type NodeProps } from '@xyflow/react'
import type { CloudNode as CloudSession, CloudStatus } from '../types'
import { cloudState } from './cloudLayout'
import { LABEL_SIDE_PX } from './layout'
import {
  BLOCKED_TAG,
  DENSE_FORCED_COLORS,
  LABEL_FONT_PX,
  LABEL_LINE_HEIGHT,
  denseLabel,
  denseLabelGapPx,
  haloLabelExtraPx,
  denseLabelLineMaxPx,
  denseLabelRoom,
  haloWidthPx,
  isHub,
  labelScale,
  nodeSizePx,
} from './rules'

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
const STATUS: Record<CloudStatus, { words: string; variant: NonNullable<BadgeProps['variant']> }> =
  {
    working: { words: 'working', variant: 'success' },
    blocked: { words: 'blocked', variant: 'warning' },
    'review-ready': { words: 'review ready', variant: 'default' },
    completed: { words: 'completed', variant: 'secondary' },
    failed: { words: 'failed', variant: 'destructive' },
  }

/**
 * Normal look: the ring shrinks to its disc's width, so the title is held to one line instead,
 * ellipsised within the footprint layout.ts keeps (`--label-width`).
 */
const NORMAL_NAME = '[&_[data-slot=name]]:max-w-(--label-width) [&_[data-slot=name]]:truncate'

// Both ends sit on the disc's centre, hidden, so a straight edge runs centre to centre.
const HANDLE_STYLE = { top: '50%' }

/**
 * One cloud session as a React Flow node: the library ring, marked "cloud", its status a coloured
 * badge. The box is the disc, as for a local agent, so the shared layout places it.
 */
export function CloudNode({ data }: NodeProps<CloudFlowNode>) {
  const { node, dense, childCount } = data
  // The local web's dense rule (`denseLabel`): selecting the decision and the scale, not the
  // viewport, re-renders a node only when one of them changes.
  const shown = useViewportStore((s) =>
    dense
      ? denseLabel(node.depth, isHub(childCount), cloudState(node.status), s.transform[2])
      : 'none',
  )
  const scale = useViewportStore((s) =>
    dense && node.depth === 0 ? labelScale(s.transform[2]) : 1,
  )
  // Only a node that needs you draws the halo, so only it re-renders as the zoom changes.
  const haloWidth = useViewportStore((s) =>
    node.status === 'blocked' ? haloWidthPx(s.transform[2]) : undefined,
  )
  const size = nodeSizePx(node.depth, dense)
  // Both lines stay inside the room layout.ts keeps for this label (`denseLabelRoom`).
  const room = denseLabelRoom(node.title, node.depth, BLOCKED_TAG)
  const lineMax = denseLabelLineMaxPx(room.width, node.depth, scale)
  const { words, variant } = STATUS[node.status]
  const ring = {
    name: node.title,
    state: RING_STATE[node.status],
    haloWidth,
    // A session with no page has nothing to open: the same look on a plain, unfocusable group.
    interactive: node.url !== null,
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
        <AgentNodeRing
          {...ring}
          size="dense"
          className={DENSE_FORCED_COLORS}
          style={{ width: size, height: size }}
        />
      ) : (
        <AgentNodeRing
          {...ring}
          // The name is its own cut box, so a right-to-left one is cut at its end.
          name={
            <span dir="auto" className="block truncate">
              {node.title}
            </span>
          }
          size={node.depth === 0 ? 'root' : 'default'}
          // The name hangs clear of the halo's reach (the ring's own gap is a flat 8px);
          // layout.ts counts it, once, in LABEL_BELOW_PX.
          className={`[&>:first-child]:mb-(--halo-label-extra) ${NORMAL_NAME}`}
          style={
            {
              '--label-width': `${size + 2 * LABEL_SIDE_PX}px`,
              ...(haloWidth !== undefined && {
                '--halo-label-extra': `${haloLabelExtraPx(haloWidth)}px`,
              }),
            } as CSSProperties
          }
        />
      )}
      {shown !== 'none' && (
        <span
          aria-hidden="true"
          className="absolute top-full flex flex-col items-center font-semibold whitespace-nowrap text-foreground"
          style={{
            // layout.ts counts this gap (clear of the halo), line height and width in its
            // dense label footprint.
            marginTop: denseLabelGapPx(haloWidth),
            fontSize: LABEL_FONT_PX,
            lineHeight: LABEL_LINE_HEIGHT,
            transform: `scale(${scale})`,
            transformOrigin: 'top center',
          }}
        >
          <span dir="auto" className="truncate" style={{ maxWidth: lineMax }}>
            {node.title}
          </span>
          {shown === 'name-and-tag' && (
            <span className="truncate text-warning" style={{ maxWidth: lineMax }}>
              {BLOCKED_TAG}
            </span>
          )}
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
