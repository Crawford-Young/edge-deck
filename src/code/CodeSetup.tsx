import type { CloudData, CodeSnapshot } from '../api'
import { AgentsPanel, type TabChoice } from './AgentsPanel'
import { GitHubPanel } from './GitHubPanel'
import { Header } from './Header'
import { NeedsYouPanel } from './NeedsYouPanel'
import { neverRead } from './roster'
import { SnapshotAge } from './SnapshotAge'

/** Before the first snapshot, the roster is not read yet. */
const NO_ROSTER: CloudData = {
  status: 'off',
  reason: null,
  writtenAtMs: null,
  liveCloud: 0,
  islands: [],
}

export interface CodeSetupProps {
  snapshot: CodeSnapshot | null
  /** A failed snapshot read's message. */
  error?: string | null
  /** When `snapshot` was last read well. */
  readAtMs?: number
  agentsTab?: TabChoice
  onAgentsTab?: (choice: TabChoice) => void
}

export function CodeSetup({ snapshot, error, readAtMs, agentsTab, onAgentsTab }: CodeSetupProps) {
  // No snapshot and no error: the first read is in flight or the engine is still starting.
  const loading = snapshot === null && !error
  // No snapshot after a failed read: the empty values below are no answer, so the panels say so.
  const unread = snapshot === null && !loading
  return (
    <div className="relative flex h-full flex-col gap-4 p-4">
      <h1 className="sr-only">Code</h1>
      <Header data={snapshot?.header ?? null} loading={loading} />
      {error && (
        <div className="flex items-baseline gap-6 text-xl">
          <p role="alert" className="min-w-0 text-destructive-text">
            {error}
          </p>
          {snapshot !== null && readAtMs !== undefined && <SnapshotAge readAtMs={readAtMs} />}
        </div>
      )}
      <div className="flex min-h-0 flex-1 gap-4">
        <div className="flex w-[580px] shrink-0 flex-col">
          <NeedsYouPanel
            waits={snapshot?.needsYou ?? []}
            loading={loading}
            unread={unread}
            cloudUnread={neverRead(snapshot?.cloud ?? NO_ROSTER)}
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <AgentsPanel
            islands={snapshot?.graphs ?? []}
            liveAgents={snapshot?.header.liveAgents ?? 0}
            cloud={snapshot?.cloud ?? NO_ROSTER}
            loading={loading}
            unread={unread}
            tabChoice={agentsTab}
            onTabChoice={onAgentsTab}
          />
        </div>
        <div className="flex w-[640px] shrink-0 flex-col">
          <GitHubPanel />
        </div>
      </div>
    </div>
  )
}
