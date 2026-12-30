import { Badge, Button, Toggle } from '@crawfordyoung/ui'
import { useCallback, useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import {
  obsRecord,
  obsSetMute,
  obsSetScene,
  obsStream,
  type ObsConnection,
  type ObsInput,
  type ObsPending,
  type ObsState,
} from '../api'
import { Panel } from '../code/Panel'
import { CommandAlert } from './CommandAlert'
import { ConfirmButton } from './ConfirmButton'
import { DropAlarm } from './DropAlarm'
import { Notice } from './Notice'
import { streamFlags } from './streamFlags'
import { useCommand } from './useCommand'

const BADGE = 'h-9 px-4 text-xl'

// Solid Emerald is Start stream's, so no scene or audio toggle takes the library's Emerald hover:
// a tap leaves the pointer on the control, and a refused scene or a muted source would read as on.
const QUIET_HOVER = 'hover:bg-surface-raised hover:text-foreground'
// The library's selected-toggle fill in forced colours (its `FORCED_FILL`, which it doesn't export).
const FORCED_FILL =
  'forced-colors:forced-color-adjust-none forced-colors:border-[color:Highlight] forced-colors:bg-[color:Highlight] forced-colors:text-[color:HighlightText] forced-colors:hover:bg-[color:Highlight] forced-colors:hover:text-[color:HighlightText] forced-colors:focus-visible:outline-[color:CanvasText]'

const ACTIVE_SCENE = `border-accent bg-accent-subtle text-accent-subtle-foreground hover:bg-accent-subtle hover:text-accent-subtle-foreground ${FORCED_FILL}`

// Hover too: a tap leaves the pointer on the tile.
const MUTED_LIVE = `border-warning bg-warning text-warning-foreground hover:bg-warning hover:text-warning-foreground ${FORCED_FILL}`

const NOT_CONNECTED: Record<Exclude<ObsConnection, 'connected'>, [string, string]> = {
  off: [
    'No answer from OBS',
    'It may be closed or frozen. It connects on its own once OBS answers, with its WebSocket server on.',
  ],
  'no-settings': [
    'No link to OBS',
    "Its WebSocket settings are off or can't be read. Turn the server on in Tools > WebSocket Server Settings.",
  ],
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

/** The room a 4px focus ring takes, as the scroller's `p-1` and `scroll-py-1` leave it. */
const RING_PX = 4

/**
 * Scrolls `list` the least that shows `item` whole. Not `scrollIntoView`, which would scroll
 * the panel body and the page along.
 */
function revealIn(list: Element, item: Element) {
  const view = list.getBoundingClientRect()
  const { top, bottom } = item.getBoundingClientRect()
  const above = top - RING_PX - view.top
  const below = bottom + RING_PX - view.bottom
  if (above < 0) list.scrollTop += above
  else if (below > 0) list.scrollTop += below
}

/** Whether all of `item` shows in `list`, give or take the pixel a late font moves it. */
function isWhole(list: Element, item: Element) {
  const view = list.getBoundingClientRect()
  const { top, bottom } = item.getBoundingClientRect()
  return top >= view.top - 1 && bottom <= view.bottom + 1
}

/**
 * Keeps the live scene in view in the scene list: always on a switch, and when the list is
 * resized or its scenes change only if it was in view before, so a list the user scrolled
 * away is never pulled back. `ref` and `onScroll` go on the list.
 */
function useLiveSceneInView(scenes: string[], programScene: string | null) {
  const ref = useRef<HTMLDivElement>(null)
  // As of the last scroll or reveal: a resize or a reorder is too late to ask.
  const inView = useRef(false)
  // Where the list was then. A reveal's own scroll event runs a frame later, maybe after the
  // list has shrunk, and must not read as the user scrolling away.
  const seenTop = useRef(0)

  const settle = useCallback((reveal: 'always' | 'if-in-view' | 'never') => {
    const list = ref.current as HTMLDivElement
    const button = list.querySelector('[aria-pressed="true"]')
    if (!button) return
    if (reveal === 'always' || (reveal === 'if-in-view' && inView.current)) revealIn(list, button)
    inView.current = isWhole(list, button)
    seenTop.current = list.scrollTop
  }, [])

  // Set once the program scene is in the list, and changed only by a switch.
  const liveScene = scenes.find((scene) => scene === programScene)
  useLayoutEffect(() => settle('always'), [settle, liveScene])

  const names = JSON.stringify(scenes)
  useLayoutEffect(() => settle('if-in-view'), [settle, names])

  // Audio arriving and the alert take their height from the list.
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => settle('if-in-view'))
    observer.observe(ref.current as HTMLDivElement)
    return () => observer.disconnect()
  }, [settle])

  const onScroll = () => {
    if ((ref.current as HTMLDivElement).scrollTop !== seenTop.current) settle('never')
  }

  return { ref, onScroll }
}

/**
 * A titled set of controls. A `scroll` one gives up height to the others and scrolls inside
 * itself, down to the heading and one row (132px).
 */
function Group({
  title,
  scroll = false,
  ref,
  onScroll,
  children,
}: {
  title: string
  scroll?: boolean
  /** The box holding the controls, which is what scrolls. */
  ref?: RefObject<HTMLDivElement | null>
  onScroll?: () => void
  children: ReactNode
}) {
  const id = useId()
  return (
    <div className={`flex flex-col gap-2 ${scroll ? 'min-h-33' : 'shrink-0'}`}>
      <h3 id={id} className="text-xl text-muted-foreground">
        {title}
      </h3>
      <div
        ref={ref}
        onScroll={onScroll}
        role="group"
        aria-labelledby={id}
        // The scroller's padding keeps the 4px focus rings unclipped, its scroll padding does so
        // when focus scrolls a button into view, and its margin takes the room back. The
        // scrollbar says there is more, wherever the bottom edge cuts the rows.
        className={`flex flex-wrap gap-3 ${scroll ? '-m-1 min-h-0 touch-pan-y scroll-py-1 content-start overflow-y-auto overscroll-contain p-1 [scrollbar-color:rgb(var(--muted-foreground))_transparent] [scrollbar-width:thin]' : ''}`}
      >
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
      className={`min-w-40 text-xl ${alarm ? MUTED_LIVE : QUIET_HOVER}`}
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

/** Wide enough for every label an output button takes, so none shifts its neighbour. */
const OUTPUT_WIDTH = 'min-w-64'

/** An output OBS is still starting or stopping: says so and takes no tap. */
function PendingButton({ children }: { children: string }) {
  return (
    <Button size="touch" variant="outline" disabled className={`text-xl ${OUTPUT_WIDTH}`}>
      {children}
    </Button>
  )
}

const STREAM_PENDING: Record<ObsPending, string> = {
  starting: 'Starting stream…',
  stopping: 'Ending stream…',
}
const RECORD_PENDING: Record<ObsPending, string> = {
  starting: 'Starting recording…',
  stopping: 'Stopping recording…',
}

type Run = (command: Promise<void>) => void

/** Going live and ending it each take two taps. */
function StreamButton({ obs, run }: { obs: ObsState; run: Run }) {
  if (obs.streamPending) return <PendingButton>{STREAM_PENDING[obs.streamPending]}</PendingButton>
  // Keyed, so an armed button never carries over to the opposite action.
  return obs.streaming ? (
    <ConfirmButton
      key="end"
      label="End stream"
      again="Tap again to end"
      variant="destructive"
      className={OUTPUT_WIDTH}
      onConfirm={() => run(obsStream(false))}
    />
  ) : (
    <ConfirmButton
      key="start"
      label="Start stream"
      again="Tap again to go live"
      className={OUTPUT_WIDTH}
      onConfirm={() => run(obsStream(true))}
    />
  )
}

/** Stopping a recording takes two taps; starting one loses nothing, so it takes one. */
function RecordButton({ obs, run }: { obs: ObsState; run: Run }) {
  if (obs.recordPending) return <PendingButton>{RECORD_PENDING[obs.recordPending]}</PendingButton>
  return obs.recording ? (
    <ConfirmButton
      label="Stop recording"
      again="Tap again to stop"
      variant="outline"
      className={OUTPUT_WIDTH}
      onConfirm={() => run(obsRecord(false))}
    />
  ) : (
    <Button
      size="touch"
      variant="outline"
      className={`text-xl ${OUTPUT_WIDTH}`}
      onClick={() => run(obsRecord(true))}
    >
      Start recording
    </Button>
  )
}

/** The controls of a connected OBS; `run` sends a command. */
function Controls({ obs, run }: { obs: ObsState; run: Run }) {
  const mute = (input: string, muted: boolean) => run(obsSetMute(input, muted))
  const scenes = useLiveSceneInView(obs.scenes, obs.programScene)
  return (
    // As tall as the panel's body, so the scenes scroll and audio and output stay in view.
    // The padding keeps the buttons' 4px focus rings inside the body, which clips.
    <div className="flex h-full flex-col gap-5 p-1">
      <Group title="Scenes" scroll={obs.scenes.length > 0} {...scenes}>
        {obs.scenes.length === 0 && <Empty>OBS has no scenes yet</Empty>}
        {obs.scenes.map((scene) => (
          <Button
            key={scene}
            dir="auto"
            size="touch"
            variant="outline"
            className={`h-auto min-h-24 max-w-full min-w-40 text-xl whitespace-normal wrap-anywhere ${scene === obs.programScene ? ACTIVE_SCENE : QUIET_HOVER}`}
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
        <StreamButton obs={obs} run={run} />
        <RecordButton obs={obs} run={run} />
      </Group>
    </div>
  )
}

/**
 * The panel of a connected OBS. Mounted only while connected, so a refused command's
 * alert goes with the connection instead of outliving it. The alert is pinned under the
 * controls and takes its height from the scene list, which alone scrolls.
 */
function ConnectedPanel({ obs }: { obs: ObsState }) {
  // Results arrive as `obs-state`, OBS's own refusals included; `error` is a command that
  // never reached OBS.
  const { error, run } = useCommand()
  const message = error ?? obs.refusal
  return (
    <Panel
      title="OBS"
      count={<Status obs={obs} />}
      footer={
        streamFlags(obs).dropped ? (
          <DropAlarm message={message} />
        ) : (
          message !== null && <CommandAlert>{message}</CommandAlert>
        )
      }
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
  const { lost, dropped } = streamFlags(obs)
  const [title, recovery] =
    // A refused password still needs its own fix, live or not.
    lost && obs.connection !== 'auth-failed' ? LOST_LIVE : NOT_CONNECTED[obs.connection]
  return (
    <Panel title="OBS" footer={dropped && <DropAlarm />}>
      <Notice title={title}>{recovery}</Notice>
    </Panel>
  )
}
