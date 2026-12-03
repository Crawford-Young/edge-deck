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
import { Notice } from './Notice'

/** How long a first tap on End stream stays armed for the second. */
export const END_CONFIRM_MS = 4000

const NOT_CONNECTED: Record<Exclude<ObsConnection, 'connected'>, [string, string]> = {
  off: ["OBS isn't running", 'It connects on its own once OBS opens with its WebSocket server on.'],
  'auth-failed': [
    'OBS refused the password',
    'Check Tools > WebSocket Server Settings in OBS. It tries again on its own.',
  ],
  connecting: ['Connecting to OBS…', 'Scenes, audio and output controls appear once it answers.'],
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  const id = useId()
  return (
    <div className="flex flex-col gap-3">
      <h3 id={id} className="text-xl text-muted-foreground">
        {title}
      </h3>
      <div role="group" aria-labelledby={id} className="flex flex-wrap gap-3">
        {children}
      </div>
    </div>
  )
}

/** Pressed while the source is live; a muted one carries a warning-toned "Muted". */
function MuteToggle({
  label,
  input,
  onMute,
}: {
  label: string
  input: ObsInput
  onMute: (input: string, muted: boolean) => void
}) {
  return (
    <Toggle
      size="touch"
      variant="outline"
      className="min-w-40 text-xl"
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

/**
 * The controls of a connected OBS. Mounted only while connected, so a refused
 * command's alert goes with the connection instead of outliving it.
 */
function Controls({ obs }: { obs: ObsState }) {
  const [error, setError] = useState<string | null>(null)
  // Results arrive as `obs-state`; only a refusal needs saying here.
  const run = (command: Promise<void>) => {
    setError(null)
    command.catch((e: unknown) => setError(String(e)))
  }
  const mute = (input: string, muted: boolean) => run(obsSetMute(input, muted))
  return (
    <div className="flex flex-col gap-6">
      <Group title="Scenes">
        {obs.scenes.map((scene) => (
          <Button
            key={scene}
            size="touch"
            variant={scene === obs.programScene ? 'default' : 'outline'}
            className="min-w-40 text-xl"
            aria-pressed={scene === obs.programScene}
            onClick={() => run(obsSetScene(scene))}
          >
            {scene}
          </Button>
        ))}
      </Group>
      <Group title="Audio">
        {obs.mic && <MuteToggle label="Mic" input={obs.mic} onMute={mute} />}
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
      {error && (
        <p role="alert" className="text-xl text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

/** Scenes, mic and desktop mute, stream and recording, over obs-websocket. */
export function ObsPanel({ obs }: { obs: ObsState }) {
  const status = (obs.streaming || obs.recording) && (
    <span className="flex gap-2 normal-case">
      {obs.streaming && <Badge variant="destructive">Live</Badge>}
      {obs.recording && <Badge variant="secondary">Recording</Badge>}
    </span>
  )
  return (
    <Panel title="OBS" count={status}>
      {obs.connection === 'connected' ? (
        <Controls obs={obs} />
      ) : (
        <Notice title={NOT_CONNECTED[obs.connection][0]}>{NOT_CONNECTED[obs.connection][1]}</Notice>
      )}
    </Panel>
  )
}
