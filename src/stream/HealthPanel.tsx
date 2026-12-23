import { StatTile } from '@crawfordyoung/ui'
import type { ReactNode } from 'react'
import type { ObsHealth, ObsState } from '../api'
import { LabelBadge } from '../LabelBadge'
import { Panel } from '../code/Panel'
import { runningTime } from '../code/format'
import { Notice } from './Notice'
import { streamFlags, type StreamFlags } from './streamFlags'

const UNKNOWN = '—'
const NOT_LIVE = 'Not live'
// Sized for the 2560x720 display: the library's tile reads too small at arm's length.
const TILE = '[&>dt]:text-lg [&>dd]:text-3xl'

const count = new Intl.NumberFormat('en-US')

const figure = (value: ReactNode) => (
  <span className="font-mono whitespace-nowrap tabular-nums">{value}</span>
)

function Tiles({
  health,
  streaming,
  flags: { dropping, stalled },
  viewers,
}: {
  health: ObsHealth
  streaming: boolean
  flags: StreamFlags
  viewers: number | null
}) {
  const live = (value: ReactNode) =>
    streaming ? { value: figure(value) } : { unavailable: NOT_LIVE }
  return (
    <div className="grid grid-cols-2 gap-3">
      <StatTile className={TILE} label="Uptime" {...live(runningTime(health.uptimeMs))} />
      <StatTile
        className={TILE}
        label="Viewers"
        value={figure(viewers === null ? UNKNOWN : count.format(viewers))}
      />
      <StatTile
        className={`${TILE} ${stalled ? 'border-destructive' : ''}`}
        label="Bitrate"
        // The unit and its space are smaller, so even six digits fit the tile on one line.
        {...live(
          <>
            {count.format(Math.round(health.bitrateKbps))}
            <span className="text-xl"> kb/s</span>
          </>,
        )}
        hint={
          stalled ? (
            <LabelBadge asChild variant="destructive" className="text-base">
              <span>Not sending</span>
            </LabelBadge>
          ) : undefined
        }
      />
      <StatTile
        className={`${TILE} ${dropping ? 'border-warning' : ''}`}
        label="Dropped frames"
        {...live(`${health.droppedPct.toFixed(1)}%`)}
        hint={
          dropping ? (
            <LabelBadge asChild variant="warning" className="text-base">
              <span>{`Over ${health.droppedWarnPct}%`}</span>
            </LabelBadge>
          ) : undefined
        }
      />
      <StatTile className={TILE} label="CPU" value={figure(`${health.cpuPct.toFixed(1)}%`)} />
      <StatTile
        className={TILE}
        label="Render lag"
        value={figure(`${health.renderSkippedPct.toFixed(1)}%`)}
        hint={
          <span className="text-lg text-muted-foreground">
            Avg render{' '}
            <span className="font-mono tabular-nums">{`${health.renderMs.toFixed(1)} ms`}</span>
          </span>
        }
      />
    </div>
  )
}

/** Stream health from OBS's once-a-second sample, plus Twitch's viewer count. */
export function HealthPanel({ obs, viewers }: { obs: ObsState; viewers: number | null }) {
  return (
    <Panel title="Health">
      {obs.connection !== 'connected' ? (
        <Notice title="No stats until OBS connects" />
      ) : obs.health === null ? (
        <Notice title="Waiting for the first OBS sample…" />
      ) : (
        <Tiles
          health={obs.health}
          streaming={obs.streaming}
          flags={streamFlags(obs)}
          viewers={viewers}
        />
      )}
    </Panel>
  )
}
