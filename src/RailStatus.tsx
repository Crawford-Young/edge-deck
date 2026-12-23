import { MicOff, TriangleAlert, type LucideIcon } from 'lucide-react'
import type { ObsState } from './api'
import { LabelBadge } from './LabelBadge'
import { streamFlags, type StreamFlags } from './stream/streamFlags'

interface Tile {
  flag: keyof StreamFlags
  text: string
  variant: 'destructive' | 'warning'
  /** Alarms only: "Live" and "Not sending" are both red, so colour can't tell them apart. */
  Icon?: LucideIcon
}

// Top to bottom. The first five say how the stream is going, so that answer never moves.
const TILES: Tile[] = [
  { flag: 'live', text: 'Live', variant: 'destructive' },
  { flag: 'lost', text: 'Lost OBS', variant: 'warning', Icon: TriangleAlert },
  { flag: 'reconnecting', text: 'Reconnecting', variant: 'warning', Icon: TriangleAlert },
  { flag: 'stalled', text: 'Not sending', variant: 'destructive', Icon: TriangleAlert },
  { flag: 'dropped', text: 'Stream dropped', variant: 'destructive', Icon: TriangleAlert },
  { flag: 'dropping', text: 'Dropping frames', variant: 'warning', Icon: TriangleAlert },
  { flag: 'micMuted', text: 'Mic muted', variant: 'warning', Icon: MicOff },
]

/** Whether the stream is live and what is wrong with it, on every setup; empty when not live and not dropped. */
export function RailStatus({ obs }: { obs: ObsState }) {
  const flags = streamFlags(obs)
  return (
    // Bleeds over the rail's padding: "Reconnecting" needs the full width.
    <div role="status" aria-label="Stream status" className="-mx-2 mt-4 flex flex-1 flex-col gap-1">
      {TILES.filter(({ flag }) => flags[flag]).map(({ flag, text, variant, Icon }) => (
        <LabelBadge
          key={flag}
          variant={variant}
          className={`${
            flag === 'reconnecting' ? 'text-base tracking-tight' : 'text-xl'
          } flex-col justify-center gap-1 rounded-none px-1 py-2 text-center leading-tight whitespace-normal`}
        >
          {Icon && <Icon aria-hidden className="size-6" />}
          {text}
        </LabelBadge>
      ))}
    </div>
  )
}
