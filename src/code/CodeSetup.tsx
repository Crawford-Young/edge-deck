import type { CloudData, CodeSnapshot } from '../api'
import { AgentsPanel } from './AgentsPanel'
import { GitHubPanel } from './GitHubPanel'
import { Header } from './Header'
import { NeedsYouPanel } from './NeedsYouPanel'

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
}

export function CodeSetup({ snapshot, error }: CodeSetupProps) {
  return (
    <div className="relative flex h-full flex-col gap-4 p-4">
      <h1 className="sr-only">Code</h1>
      <Header data={snapshot?.header ?? null} />
      {error && (
        <p role="alert" className="text-xl text-destructive">
          {error}
        </p>
      )}
      <div className="flex min-h-0 flex-1 gap-4">
        <div className="flex w-[580px] shrink-0 flex-col">
          <NeedsYouPanel waits={snapshot?.needsYou ?? []} />
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <AgentsPanel
            islands={snapshot?.graphs ?? []}
            liveAgents={snapshot?.header.liveAgents ?? 0}
            cloud={snapshot?.cloud ?? NO_ROSTER}
          />
        </div>
        <div className="flex w-[640px] shrink-0 flex-col">
          <GitHubPanel />
        </div>
      </div>
    </div>
  )
}
