import type { CSSProperties } from 'react'
import { AgentNodeRing, type AgentNodeState } from '@crawfordyoung/ui'
import { Handle, Position, useViewportStore, type Node, type NodeProps } from '@xyflow/react'
import type { AgentState, GraphAgent } from '../types'
import {
  DENSE_FORCED_COLORS,
  LABEL_FONT_PX,
  LABEL_LINE_HEIGHT,
  NEEDS_YOU_TAG,
  agentLabel,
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
import { LABEL_SIDE_PX } from './layout'

export type AgentNodeData = { agent: GraphAgent; dense: boolean; childCount: number }

export type AgentFlowNode = Node<AgentNodeData, 'agent'>

const RING_STATE: Record<AgentState, AgentNodeState> = {
  working: 'working',
  needs_you: 'needs-you',
  idle: 'idle',
  done: 'done',
}

/**
 * Normal look: the ring is as wide as the footprint layout.ts keeps (`--label-width`), one line
 * a part, so its height is bounded too: the name (ellipsised), the charge key on a line of its
 * own (`ChargeKey`), then `state · $cost`, never wrapped. The library draws charge, state and
 * cost as one row, so the dot after the charge, left at a line's end, is hidden.
 */
const NORMAL_LABEL = [
  '[&_[data-slot=name]]:max-w-(--label-width)',
  '[&_[data-slot=name]]:truncate',
  '[&_[data-slot=detail]]:w-(--label-width)',
  '[&_[data-slot=detail]]:flex-wrap',
  '[&_[data-slot=detail]]:gap-y-0',
  '[&_[data-slot=detail]]:whitespace-nowrap',
  '[&_[data-slot=detail]>:first-child:not([data-slot=state])+[aria-hidden]]:hidden',
].join(' ')

/** A key's trailing number, `issue_<repo>-512`'s `-512`: what tells two apart. */
const KEY_NUMBER = /[-#]\d+$/

/** A charge key on one line, cut before its number; assistive tech reads all of it. */
function ChargeKey({ value }: { value: string }) {
  const number = KEY_NUMBER.exec(value)?.[0] ?? ''
  return (
    <span className="flex w-(--label-width) justify-center">
      <span aria-hidden="true" className="truncate">
        {value.slice(0, value.length - number.length)}
      </span>
      <span aria-hidden="true" className="shrink-0">
        {number}
      </span>
      <span className="sr-only">{value}</span>
    </span>
  )
}

// Both ends sit on the disc's centre, hidden, so a straight edge runs centre to centre.
const HANDLE_STYLE = { top: '50%' }

/**
 * One agent as a React Flow node. The node's box is the disc, so React Flow's
 * position (with a centred node origin) is the disc's centre; labels hang below.
 */
export function AgentNode({ data }: NodeProps<AgentFlowNode>) {
  const { agent, dense, childCount } = data
  // Selecting the label decision and the scale (not the viewport) re-renders a node only
  // when one of them changes: a pan never does, and only a root's scale follows the zoom.
  const shown = useViewportStore((s) =>
    dense ? denseLabel(agent.depth, isHub(childCount), agent.state, s.transform[2]) : 'none',
  )
  const scale = useViewportStore((s) =>
    dense && agent.depth === 0 ? labelScale(s.transform[2]) : 1,
  )
  // Only a node that needs you draws the halo, so only it re-renders as the zoom changes.
  const haloWidth = useViewportStore((s) =>
    agent.state === 'needs_you' ? haloWidthPx(s.transform[2]) : undefined,
  )
  const size = nodeSizePx(agent.depth, dense)
  const name = agentLabel(agent)
  // Both lines stay inside the room layout.ts keeps for this label (`denseLabelRoom`).
  const room = denseLabelRoom(name, agent.depth, NEEDS_YOU_TAG)
  const lineMax = denseLabelLineMaxPx(room.width, agent.depth, scale)
  const ring = {
    name,
    state: RING_STATE[agent.state],
    charge: agent.chargeKey === null ? undefined : <ChargeKey value={agent.chargeKey} />,
    cost:
      agent.costUsd === null ? undefined : (
        <span className="font-mono tabular-nums">{`$${agent.costUsd.toFixed(2)}`}</span>
      ),
    context: agent.contextPct ?? undefined,
    haloWidth,
    // An agent with no terminal has nothing to focus: the same look on a plain, unfocusable group.
    interactive: agent.focus !== null,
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
              {name}
            </span>
          }
          size={agent.depth === 0 ? 'root' : 'default'}
          // The name hangs clear of the halo's reach (the ring's own gap is a flat 8px);
          // layout.ts counts it, once, in LABEL_BELOW_PX.
          className={`[&>:first-child]:mb-(--halo-label-extra) ${NORMAL_LABEL}`}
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
            {name}
          </span>
          {shown === 'name-and-tag' && (
            <span className="truncate text-warning" style={{ maxWidth: lineMax }}>
              {NEEDS_YOU_TAG}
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
