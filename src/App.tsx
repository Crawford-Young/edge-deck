import { useState } from 'react'
import type { TabChoice } from './code/AgentsPanel'
import { CodeSetup } from './code/CodeSetup'
import { Rail } from './Rail'
import { StreamSetup } from './stream/StreamSetup'
import { useObs } from './stream/useLive'
import { useCodeSnapshot } from './code/useCodeSnapshot'
import { useSetups } from './useSetups'

export function App() {
  const { selected, select } = useSetups()
  const obs = useObs()
  const { snapshot, error, readAtMs } = useCodeSnapshot()
  // Held here so the Agents tab outlives the Code setup, which a setup switch unmounts.
  const [agentsTab, setAgentsTab] = useState<TabChoice>()
  return (
    <div className="flex h-full">
      <Rail obs={obs} selected={selected} onSelect={select} />
      <main className="relative min-w-0 flex-1 overflow-hidden">
        {selected === 'code' ? (
          <CodeSetup
            snapshot={snapshot}
            error={error}
            readAtMs={readAtMs}
            agentsTab={agentsTab}
            onAgentsTab={setAgentsTab}
          />
        ) : (
          <StreamSetup />
        )}
      </main>
    </div>
  )
}
