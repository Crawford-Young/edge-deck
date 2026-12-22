import { Badge, Button, Toggle } from '@crawfordyoung/ui'
import { useEffect, useId, useState, type ReactNode } from 'react'
import {
  obsRecord,
  obsSetMute,
  obsSetScene,
  obsStream,
  type ObsConnection,
  type ObsInput,
  type ObsState,
} from '../api'
import { Panel } from '../code/Panel'
import { CommandAlert } from './CommandAlert'
import { Notice } from './Notice'
import { streamFlags } from './streamFlags'
import { useCommand } from './useCommand'

/** How long a first tap on End stream stays armed for the second. */
export const END_CONFIRM_MS = 4000

const BADGE = 'h-9 px-4 text-xl'

// Solid Emerald is Start stream's, so neither scene look takes the library's Emerald hover:
// a tap leaves the pointer on the scene, and a refused one would read as the active one.
const ACTIVE_SCENE =
  'border-accent bg-accent-subtle text-accent-subtle-foreground hover:bg-accent-subtle hover:text-accent-subtle-foreground'
const OTHER_SCENE = 'hover:bg-surface-raised hover:text-foreground'

// Hover too: a tap leaves the pointer on the tile.
const MUTED_LIVE =
  'border-warning bg-warning text-warning-foreground hover:bg-warning hover:text-warning-foreground'

const NOT_CONNECTED: Record<Exclude<ObsConnection, 'connected'>, [string, string]> = {
  off: ["OBS isn't running", 'It connects on its own once OBS opens with its WebSocket server on.'],
  'auth-failed': [
    'OBS refused the password',
    'Check Tools > WebSocket Server Settings in OBS. It tries again on its own.',
  ],
  connecting: ['Connecting to OBS…', 'Scenes, audio and output controls appear once it answers.'],
}

/** The link dropped while OBS was streaming: the stream itself may be fine. */
const LOST_LIVE: [string, string] = [
  'Lost OBS, was live',
  'The stream may still be running. This reconnects on its own once OBS answers.',
]

function Group({ title, children }: { title: string; children: ReactNode }) {
  const id = useId()
  return (
    <div className="flex flex-col gap-2">
      <h3 id={id} className="text-xl text-muted-foreground">
        {title}
      </h3>
      <div role="group" aria-labelledby={id} className="flex flex-wrap gap-3">
        {children}
      </div>
    </div>
  )
}

/** What a group with no controls says instead. */
function Empty({ children }: { children: string }) {
  return <p className="text-xl text-muted-foreground">{children}</p>
}

/**
 * Pressed while the source is live; a muted one carries a warning-toned "Muted", and
 * `alarm` fills the whole tile with that tone.
 */
function MuteToggle({
  label,
  input,
  alarm = false,
  onMute,
}: {
  label: string
  input: ObsInput
  alarm?: boolean
  onMute: (input: string, muted: boolean) => void
}) {
  return (
    <Toggle
      size="touch"
      variant="outline"
      className={`min-w-40 text-xl ${alarm ? MUTED_LIVE : ''}`}
      pressed={!input.muted}
      onPressedChange={(live) => onMute(input.name, !live)}
    >
      <span>{label}</span>{' '}
      {input.muted ? (
        <Badge asChild variant="warning" className="text-base">
          <span>Muted</span>
        </Badge>
      ) : (
        <span className="text-base">On</span>
      )}
    </Toggle>
  )
}

/** End stream asks for a second tap within `END_CONFIRM_MS`, then reverts. */
function EndStreamButton({ onEnd }: { onEnd: () => void }) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => setArmed(false), END_CONFIRM_MS)
    return () => clearTimeout(timer)
  }, [armed])
  return (
    <Button
      size="touch"
      variant="destructive"
      className="min-w-56 text-xl"
      onClick={() => {
        // The confirming tap disarms at once, whatever OBS answers.
        setArmed(!armed)
        if (armed) onEnd()
      }}
    >
      {armed ? 'Tap again to end' : 'End stream'}
    </Button>
  )
}

/** The controls of a connected OBS; `run` sends a command. */
function Controls({ obs, run }: { obs: ObsState; run: (command: Promise<void>) => void }) {
  const mute = (input: string, muted: boolean) => run(obsSetMute(input, muted))
  return (
    // The padding keeps the buttons' 4px focus rings inside the scroller, which clips.
    <div className="flex flex-col gap-5 p-1">
      <Group title="Scenes">
        {obs.scenes.length === 0 && <Empty>OBS has no scenes yet</Empty>}
        {obs.scenes.map((scene) => (
          <Button
            key={scene}
            size="touch"
            variant="outline"
            className={`min-w-40 text-xl ${scene === obs.programScene ? ACTIVE_SCENE : OTHER_SCENE}`}
            aria-pressed={scene === obs.programScene}
            onClick={() => run(obsSetScene(scene))}
          >
            {scene}
          </Button>
        ))}
      </Group>
      <Group title="Audio">
        {!obs.mic && !obs.desktop && <Empty>OBS has no mic or desktop audio</Empty>}
        {obs.mic && (
          <MuteToggle label="Mic" input={obs.mic} alarm={streamFlags(obs).micMuted} onMute={mute} />
        )}
        {obs.desktop && <MuteToggle label="Desktop" input={obs.desktop} onMute={mute} />}
      </Group>
      <Group title="Output">
        {obs.streaming ? (
          <EndStreamButton onEnd={() => run(obsStream(false))} />
        ) : (
          <Button size="touch" className="min-w-56 text-xl" onClick={() => run(obsStream(true))}>
            Start stream
          </Button>
        )}
        <Button
          size="touch"
          variant="outline"
          className="min-w-56 text-xl"
          onClick={() => run(obsRecord(!obs.recording))}
        >
          {obs.recording ? 'Stop recording' : 'Start recording'}
        </Button>
      </Group>
    </div>
  )
}

/**
 * The panel of a connected OBS. Mounted only while connected, so a refused command's
 * alert goes with the connection instead of outliving it. The alert is pinned under the
 * scrolling controls, so it is in view however many rows the scenes take.
 */
function ConnectedPanel({ obs }: { obs: ObsState }) {
  // Results arrive as `obs-state`; only a refusal needs saying here.
  const { error, run } = useCommand()
  return (
    <Panel
      title="OBS"
      count={<Status obs={obs} />}
      footer={error !== null && <CommandAlert>{error}</CommandAlert>}
    >
      <Controls obs={obs} run={run} />
    </Panel>
  )
}

/** The connected panel's header badges. "Live" shows only while nothing is wrong with the stream. */
function Status({ obs }: { obs: ObsState }) {
  const { live, reconnecting, stalled } = streamFlags(obs)
  return (
    <span className="flex gap-2 normal-case">
      {reconnecting && (
        <Badge variant="warning" className={BADGE}>
          Reconnecting
        </Badge>
      )}
      {stalled && (
        <Badge variant="destructive" className={BADGE}>
          Not sending
        </Badge>
      )}
      {live && (
        <Badge variant="destructive" className={BADGE}>
          Live
        </Badge>
      )}
      {obs.recording && (
        <Badge variant="secondary" className={BADGE}>
          Recording
        </Badge>
      )}
    </span>
  )
}

/** Scenes, mic and desktop mute, stream and recording, over obs-websocket. */
export function ObsPanel({ obs }: { obs: ObsState }) {
  if (obs.connection === 'connected') return <ConnectedPanel obs={obs} />
  const [title, recovery] =
    // A refused password still needs its own fix, live or not.
    streamFlags(obs).lost && obs.connection !== 'auth-failed'
      ? LOST_LIVE
      : NOT_CONNECTED[obs.connection]
  return (
    <Panel title="OBS">
      <Notice title={title}>{recovery}</Notice>
    </Panel>
  )
}
