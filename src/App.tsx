import { CodeSetup } from './code/CodeSetup'
import { Rail } from './Rail'
import { StreamSetup } from './stream/StreamSetup'
import { useObs } from './stream/useLive'
import { useCodeSnapshot } from './code/useCodeSnapshot'
import { useSetups } from './useSetups'

export function App() {
  const { selected, select } = useSetups()
  const obs = useObs()
  const { snapshot, error } = useCodeSnapshot()
  return (
    <div className="flex h-full">
      <Rail obs={obs} selected={selected} onSelect={select} />
      <main className="relative min-w-0 flex-1 overflow-hidden">
        {selected === 'code' ? <CodeSetup snapshot={snapshot} error={error} /> : <StreamSetup />}
      </main>
    </div>
  )
}
