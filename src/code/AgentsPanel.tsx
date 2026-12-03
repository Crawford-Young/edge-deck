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

/** The one line the Cloud tab shows over its web, or null when the roster is fine. */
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
 * One tab's body. Both stay mounted, the hidden one invisible but laid out, so each web keeps its
 * own measured size, fitted view and auto-fit state across switches.
 */
function Pane({ shown, children }: { shown: boolean; children: ReactNode }) {
  return (
    <div className="absolute inset-0" style={{ visibility: shown ? 'visible' : 'hidden' }}>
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
  const note = cloudNote(cloud, now)
  const cloudNodes = cloud.islands.some((i) => i.nodes.length > 0)

  return (
    <Panel
      title="Agents"
      count={
        <div className="flex items-center gap-6">
          <ToggleGroup
            type="single"
            size="touch"
            aria-label="Agents shown"
            className="normal-case tracking-normal"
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
          <span>{tab === 'cloud' ? cloud.liveCloud : localCount}</span>
        </div>
      }
      scroll={false}
    >
      <Pane shown={tab === 'cloud'}>
        {cloudNodes && <CloudWeb islands={cloud.islands} />}
        {note !== null && (
          <p className="pointer-events-none absolute top-0 left-0 text-xl text-muted-foreground">
            {note}
          </p>
        )}
      </Pane>
      <Pane shown={tab === 'local'}>
        {total === 0 ? (
          <p className="text-xl text-muted-foreground">No agents running</p>
        ) : (
          <AgentWeb islands={islands} />
        )}
      </Pane>
    </Panel>
  )
}
