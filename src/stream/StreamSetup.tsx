import type { ReactNode } from 'react'
import { ChatPanel } from './ChatPanel'
import { EventsPanel } from './EventsPanel'
import { HealthPanel } from './HealthPanel'
import { ObsPanel } from './ObsPanel'
import { useObs, useTwitch } from './useLive'

function PanelGroup({
  label,
  className,
  children,
}: {
  label: string
  className: string
  children: ReactNode
}) {
  return (
    <div role="group" aria-label={label} className={`flex gap-4 ${className}`}>
      {children}
    </div>
  )
}

/**
 * The Stream setup, left to right: what drives the stream (OBS, health), then past a rule
 * what comes back from it (chat, events).
 */
export function StreamSetup() {
  const obs = useObs()
  const twitch = useTwitch()
  // The first poll after an outage runs before the session is back.
  const viewers = twitch.auth.status === 'signed-in' ? twitch.viewers : null
  return (
    <div className="relative flex h-full flex-col p-4">
      <h1 className="sr-only">Stream</h1>
      <div className="flex min-h-0 flex-1 gap-6">
        <PanelGroup label="Stream controls" className="shrink-0">
          <div className="flex w-[640px] shrink-0 flex-col">
            <ObsPanel obs={obs} />
          </div>
          <div className="flex w-[500px] shrink-0 flex-col">
            <HealthPanel obs={obs} viewers={viewers} />
          </div>
        </PanelGroup>
        <PanelGroup label="Live feeds" className="min-w-0 flex-1 border-l border-border pl-6">
          <div className="flex min-w-0 flex-1 flex-col">
            <ChatPanel twitch={twitch} />
          </div>
          <div className="flex w-[560px] shrink-0 flex-col">
            <EventsPanel twitch={twitch} />
          </div>
        </PanelGroup>
      </div>
    </div>
  )
}
