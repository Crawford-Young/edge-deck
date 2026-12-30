import { ToggleGroup, ToggleGroupItem } from '@crawfordyoung/ui'
import { useEffect, useState, type ReactNode } from 'react'
import { age } from './format'
import { AgentWeb } from './graph/AgentWeb'
import { CloudWeb } from './graph/CloudWeb'
import { isDense, webCounts } from './graph/rules'
import { Panel } from './Panel'
import { neverRead } from './roster'
import type { CloudData, Island } from './types'
import { useNow } from './useNow'

type Tab = 'cloud' | 'local'

export interface TabChoice {
  tab: Tab
  /** The opening tab is decided (by the first roster read or a tap): nothing moves it again. */
  settled: boolean
}

const OPENING: TabChoice = { tab: 'cloud', settled: false }

interface AgentsPanelProps {
  islands: readonly Island[]
  liveAgents: number
  cloud: CloudData
  /** No snapshot yet: Local says so rather than that no agents run. */
  loading?: boolean
  /** The read failed with no snapshot: both tabs say so, and neither counts. */
  unread?: boolean
  /** The choice an earlier mount reported through `onTabChoice`. */
  tabChoice?: TabChoice
  /** Reports the choice, so the caller can keep it while the panel is unmounted. */
  onTabChoice?: (choice: TabChoice) => void
}

/** The line beside the switch: words that may truncate, then a roster age that never does. */
interface Note {
  text: string
  /** The roster's own words, in any script: it takes its own direction, and is what truncates. */
  reason?: string
  aged?: { before: string; value: string }
}

/** What the Cloud tab says beside the switch, or null when the roster is fine. */
function cloudNote(cloud: CloudData, now: number): Note | null {
  const aged = (before: string, writtenAtMs: number) => ({
    before,
    value: age(now - writtenAtMs),
  })
  switch (cloud.status) {
    case 'off':
      return { text: 'Reading the cloud roster…' }
    case 'unavailable': {
      const said =
        cloud.reason === null
          ? { text: 'Cloud roster unavailable' }
          : { text: 'Cloud roster unavailable: ', reason: cloud.reason }
      // A failed read still draws the last good roster, so say how old it is.
      return cloud.writtenAtMs === null
        ? said
        : { ...said, aged: aged(' · roster from ', cloud.writtenAtMs) }
    }
    case 'stale':
      return cloud.writtenAtMs === null
        ? { text: 'Roster is stale' }
        : { text: '', aged: aged('Roster from ', cloud.writtenAtMs) }
    case 'ok':
      return cloud.islands.length === 0 ? { text: 'No cloud sessions' } : null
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

export function AgentsPanel({
  islands,
  liveAgents,
  cloud,
  loading = false,
  unread = false,
  tabChoice = OPENING,
  onTabChoice,
}: AgentsPanelProps) {
  const now = useNow()
  const [choice, setChoice] = useState(tabChoice)
  const { tab, settled } = choice
  // The first roster read decides the opening tab: unavailable opens on Local. A later failure,
  // or anything after the user picks a tab, never moves it.
  if (!settled && cloud.status !== 'off') {
    setChoice({ tab: cloud.status === 'unavailable' ? 'local' : tab, settled: true })
  }
  useEffect(() => onTabChoice?.(choice), [choice, onTabChoice])

  const { total, working, finished, depth } = webCounts(islands)
  const localCount = isDense(total)
    ? `${total} total · ${working} working · ${finished} finished · ${depth} deep`
    : String(liveAgents)
  const emptyLocal = loading ? 'Loading…' : unread ? 'Local agents not read' : 'No agents running'
  const localNote = total > 0 ? null : { text: emptyLocal }
  const cloudLine = unread ? { text: 'Cloud roster not read' } : cloudNote(cloud, now)
  const note: Note | null = tab === 'cloud' ? cloudLine : localNote
  // A roster never read has no count to give: its zero would be no answer.
  const counted = !loading && !unread && !(tab === 'cloud' && neverRead(cloud))
  const cloudNodes = cloud.islands.some((i) => i.nodes.length > 0)

  return (
    <Panel
      title="Agents"
      count={
        counted && (
          <span className="font-mono tabular-nums normal-case">
            {tab === 'cloud' ? cloud.liveCloud : localCount}
          </span>
        )
      }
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
      {/* The band stops 128px short of the right edge, clear of Re-fit (96px plus React Flow's
          15px panel margin); it lets drags through to the canvas outside the switch. Its padding keeps the
          switch's 4px focus ring inside the panel body, which clips. */}
      <div className="pointer-events-none absolute top-0 right-32 left-0 z-10 flex items-center gap-6 p-1">
        <ToggleGroup
          type="single"
          size="touch"
          aria-label="Agents shown"
          className="pointer-events-auto shrink-0"
          disallowDeselect
          value={tab}
          onValueChange={(value) => setChoice({ tab: value as Tab, settled: true })}
        >
          <ToggleGroupItem value="cloud">Cloud</ToggleGroupItem>
          <ToggleGroupItem value="local">Local</ToggleGroupItem>
        </ToggleGroup>
        {note !== null && (
          <p className="flex min-w-0 text-xl text-muted-foreground">
            {note.reason === undefined ? (
              <span className="min-w-0 truncate">{note.text}</span>
            ) : (
              <>
                <span className="shrink-0 whitespace-pre">{note.text}</span>
                <span dir="auto" className="min-w-0 truncate">
                  {note.reason}
                </span>
              </>
            )}
            {note.aged !== undefined && (
              <span className="shrink-0 whitespace-pre">
                {note.aged.before}
                <span className="font-mono tabular-nums">{note.aged.value}</span> ago
              </span>
            )}
          </p>
        )}
      </div>
    </Panel>
  )
}
