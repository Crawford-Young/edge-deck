import { ToggleGroup, ToggleGroupItem } from '@crawfordyoung/ui'
import { useState, type ReactNode } from 'react'
import { age } from './format'
import { AgentWeb } from './graph/AgentWeb'
import { CloudWeb } from './graph/CloudWeb'
import { isDense, webCounts } from './graph/rules'
import { Panel } from './Panel'
import type { CloudData, Island } from './types'
import { useNow } from './useNow'

type Tab = 'cloud' | 'local'

const isTab = (value: string): value is Tab => value === 'cloud' || value === 'local'

interface AgentsPanelProps {
  islands: readonly Island[]
  liveAgents: number
  cloud: CloudData
}

/** The one line the Cloud tab shows beside the switch, or null when the roster is fine. */
function cloudNote(cloud: CloudData, now: number): string | null {
  switch (cloud.status) {
    case 'off':
      return 'Reading the cloud roster…'
    case 'unavailable':
      return cloud.reason === null
        ? 'Cloud roster unavailable'
        : `Cloud roster unavailable: ${cloud.reason}`
    case 'stale':
      return cloud.writtenAtMs === null
        ? 'Roster is stale'
        : `Roster from ${age(now - cloud.writtenAtMs)} ago`
    case 'ok':
      return cloud.islands.length === 0 ? 'No cloud sessions' : null
  }
}

/**
 * One tab's web. Both stay mounted and laid out, so each keeps its measured size, fitted view and
 * auto-fit state across switches. The hidden one is transparent rather than visibility:hidden
 * (React Flow sets visibility:visible on every measured node, which would show through), inert
 * (no taps, focus or accessibility tree) and stacked beneath the shown one.
 */
function Pane({ name, shown, children }: { name: Tab; shown: boolean; children: ReactNode }) {
  return (
    <div
      data-pane={name}
      className={shown ? 'absolute inset-0' : 'absolute inset-0 opacity-0'}
      style={{ zIndex: shown ? 1 : 0 }}
      inert={!shown}
      aria-hidden={shown ? undefined : true}
    >
      {children}
    </div>
  )
}

export function AgentsPanel({ islands, liveAgents, cloud }: AgentsPanelProps) {
  const now = useNow()
  const [tab, setTab] = useState<Tab>('cloud')
  // Until the user picks a tab, an unavailable roster opens the setup on Local, once.
  const [settled, setSettled] = useState(false)
  if (!settled && cloud.status === 'unavailable') {
    setSettled(true)
    setTab('local')
  }

  const { total, working, finished, depth } = webCounts(islands)
  const localCount = isDense(total)
    ? `${total} total · ${working} working · ${finished} finished · ${depth} deep`
    : String(liveAgents)
  const note = tab === 'cloud' ? cloudNote(cloud, now) : total === 0 ? 'No agents running' : null
  const cloudNodes = cloud.islands.some((i) => i.nodes.length > 0)

  return (
    <Panel
      title="Agents"
      count={<span>{tab === 'cloud' ? cloud.liveCloud : localCount}</span>}
      scroll={false}
    >
      <Pane name="cloud" shown={tab === 'cloud'}>
        {cloudNodes && <CloudWeb islands={cloud.islands} />}
      </Pane>
      <Pane name="local" shown={tab === 'local'}>
        {total > 0 && <AgentWeb islands={islands} />}
      </Pane>
      {/* Every whole-web fit keeps the canvas's top band clear for Re-fit, so the switch and its
          one status line sit there and cost the webs no height. */}
      <div className="absolute top-0 left-0 z-10 flex items-center gap-6">
        <ToggleGroup
          type="single"
          size="touch"
          aria-label="Agents shown"
          value={tab}
          onValueChange={(value) => {
            // Radix emits '' when the pressed tab is tapped again: one tab stays shown.
            if (!isTab(value)) return
            setSettled(true)
            setTab(value)
          }}
        >
          <ToggleGroupItem value="cloud">Cloud</ToggleGroupItem>
          <ToggleGroupItem value="local">Local</ToggleGroupItem>
        </ToggleGroup>
        {note !== null && <p className="text-xl text-muted-foreground">{note}</p>}
      </div>
    </Panel>
  )
}
