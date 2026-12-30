import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type {
  CloudData,
  CloudEdge,
  CloudIsland,
  CloudNode,
  CloudRosterStatus,
  CloudStatus,
  CodeSnapshot,
  CodeSnapshotReply,
  FocusTarget,
  SessionKind,
  WaitSource,
} from './code/types'

export type {
  CloudData,
  CloudEdge,
  CloudIsland,
  CloudNode,
  CloudRosterStatus,
  CloudStatus,
  CodeSnapshot,
  CodeSnapshotReply,
  FocusTarget,
  SessionKind,
  WaitSource,
}

/**
 * "off" covers OBS closed or not answering, and no OBS settings file. "no-settings" is a
 * server switched off or a file that can't be read, with OBS perhaps running. "connecting"
 * lasts, after a link lost mid-stream, until OBS says whether it still streams.
 */
export type ObsConnection = 'off' | 'no-settings' | 'connecting' | 'connected' | 'auth-failed'

/** One of OBS's special audio inputs (mic1, desktop1), by its OBS name. */
export interface ObsInput {
  name: string
  muted: boolean
}

/** Sampled once a second while connected; the stream fields are 0 when not streaming. */
export interface ObsHealth {
  cpuPct: number
  /** Average frame render time. */
  renderMs: number
  renderSkippedPct: number
  /** Stream frames dropped by the output, as a percentage. */
  droppedPct: number
  /** The backend's threshold: dropped frames above it read as a warning. */
  droppedWarnPct: number
  bitrateKbps: number
  /** Live and sent something before, with the bitrate at 0 for several seconds. */
  stalled: boolean
  uptimeMs: number
}

/** An OBS output on its way up or down. */
export type ObsPending = 'starting' | 'stopping'

/** Everything but `connection`, `streaming` and `streamDropped` is empty unless connected. */
export interface ObsState {
  connection: ObsConnection
  /**
   * The stream is live, reconnecting included. Unless connected this is what OBS last
   * reported: true means the link to OBS dropped mid-stream, not that the stream ended.
   */
  streaming: boolean
  /**
   * The stream ended without a stop from here or from OBS. Holds, whatever the connection
   * does, until `obsDismissDrop` or a new stream.
   */
  streamDropped: boolean
  /** OBS lost the streaming server and is trying to get it back. */
  reconnecting: boolean
  recording: boolean
  /** A start or end of the stream that OBS has not confirmed yet. */
  streamPending: ObsPending | null
  /** The same for the recording. */
  recordPending: ObsPending | null
  /** Why the last command failed, ready to show; null again after the next success. */
  refusal: string | null
  /** Scene names in OBS's list order, top first. */
  scenes: string[]
  programScene: string | null
  mic: ObsInput | null
  desktop: ObsInput | null
  /** null until the first sample of a connection. */
  health: ObsHealth | null
}

/** The backend's current OBS state. */
export function obsState(): Promise<ObsState> {
  return invoke<ObsState>('obs_state')
}

// OBS commands queue a change for the connected socket and reject with the
// backend's message when OBS is not connected; the result arrives as `obs-state`.

/** Switch OBS's program scene. */
export function obsSetScene(scene: string): Promise<void> {
  return invoke<undefined>('obs_set_scene', { scene })
}

/** Mute or unmute an OBS input by its OBS name. */
export function obsSetMute(input: string, muted: boolean): Promise<void> {
  return invoke<undefined>('obs_set_mute', { input, muted })
}

/** Start (`true`) or stop the stream. */
export function obsStream(active: boolean): Promise<void> {
  return invoke<undefined>('obs_stream', { active })
}

/** Start (`true`) or stop recording. */
export function obsRecord(active: boolean): Promise<void> {
  return invoke<undefined>('obs_record', { active })
}

/** Clear `streamDropped`, whether or not OBS is connected. */
export function obsDismissDrop(): Promise<void> {
  return invoke<undefined>('obs_dismiss_drop')
}

/**
 * Bring the session's terminal tab or window to the front, or open a terminal
 * attached to a background session. Rejects with the backend's message.
 */
export function focusTerminal(session: FocusTarget): Promise<void> {
  const { pid, sessionId, title, kind } = session
  return invoke<undefined>('focus_terminal', { pid, sessionId, title, kind })
}

/**
 * Open a claude.ai page in the default browser. Rejects with the backend's
 * message for any URL that is not a plain https://claude.ai/ page.
 */
export function openUrl(url: string): Promise<void> {
  return invoke<undefined>('open_url', { url })
}

/** Call `cb` on every OBS state change; resolves to the unsubscribe function. */
export function onObsState(cb: (state: ObsState) => void): Promise<UnlistenFn> {
  return listen<ObsState>('obs-state', (event) => cb(event.payload))
}

/** "loading" until the first `gh` run returns; every state but "ok" has empty lists. */
export type GithubStatus = 'loading' | 'ok' | 'gh-missing' | 'signed-out' | 'error'

/** A PR's latest-commit check rollup; "none" when it has no checks. */
export type Checks = 'passing' | 'failing' | 'pending' | 'none'

export interface PullRequest {
  /** owner/name */
  repo: string
  number: number
  title: string
  url: string
  draft: boolean
  checks: Checks
}

export interface GithubIssue {
  /** owner/name */
  repo: string
  number: number
  title: string
  url: string
}

export interface GithubState {
  status: GithubStatus
  prs: PullRequest[]
  issues: GithubIssue[]
  /** How many match in all; each list holds at most the newest 50. */
  prTotal: number
  issueTotal: number
  /** GitHub answered only in part: something is missing from the lists. */
  partial: boolean
}

/** The backend's current GitHub state. */
export function githubState(): Promise<GithubState> {
  return invoke<GithubState>('github_state')
}

/** Call `cb` on every GitHub state change; resolves to the unsubscribe function. */
export function onGithubState(cb: (state: GithubState) => void): Promise<UnlistenFn> {
  return listen<GithubState>('github-state', (event) => cb(event.payload))
}

/**
 * Where Twitch sign-in stands. "not-configured": no client ID compiled in.
 * "checking": saved tokens are being validated (at startup, until Twitch answers).
 * "pending": the user enters `userCode` at `verificationUri` before `expiresAtMs`.
 * "error": the device flow failed; it stays while no tokens are saved, and sign-in
 * starts a new code.
 * "unavailable": a session or the credential store failed; the backend keeps the
 * saved tokens and retries them on its own.
 * "sign-out-failed": the credential store refused to delete the tokens on
 * sign-out, or once Twitch refused them; the backend never uses them again,
 * `twitchSignOut()` retries the delete and only a new sign-in's tokens replace
 * them.
 */
export type TwitchAuth =
  | { status: 'not-configured' }
  | { status: 'checking' }
  | { status: 'signed-out' }
  | { status: 'pending'; userCode: string; verificationUri: string; expiresAtMs: number }
  | { status: 'signed-in'; login: string }
  | { status: 'error'; message: string }
  | { status: 'unavailable'; message: string }
  | { status: 'sign-out-failed'; message: string }

export interface TwitchChatMessage {
  id: string
  user: string
  /** The chatter's name colour (#RRGGBB); null when they never set one. */
  color: string | null
  text: string
  /** It names the signed-in user. */
  mention: boolean
  atMs: number
}

export type TwitchEventKind = 'follow' | 'sub' | 'gift' | 'resub' | 'raid' | 'cheer'

export interface TwitchEvent {
  id: string
  kind: TwitchEventKind
  user: string
  /** e.g. "Tier 1", "5 Tier 1 subs", "Tier 1, 14 months: message", "42 viewers", "100 bits" */
  detail: string
  atMs: number
}

export interface TwitchState {
  auth: TwitchAuth
  /** The last 200 chat lines, oldest first. */
  chat: TwitchChatMessage[]
  /** The last 50 follows and the last 50 other events, together newest first. */
  events: TwitchEvent[]
  /** Live viewers, or null (offline, or no recent answer). Show it only while signed in. */
  viewers: number | null
  /** EventSub subscriptions the session was refused for good, in request order, then those revoked. */
  refused: TwitchRefusal[]
}

/** A feed Twitch would not subscribe to, or stopped, so nothing more arrives. */
export interface TwitchRefusal {
  /** The EventSub type, e.g. "channel.follow". */
  subscription: string
  /** Twitch's message, "HTTP <status>" when it sent none, or why it was revoked, e.g. "version removed". */
  reason: string
}

/** The backend's current Twitch state. */
export function twitchState(): Promise<TwitchState> {
  return invoke<TwitchState>('twitch_state')
}

/**
 * Start the device code sign-in (or a fresh code while one is pending); while
 * "unavailable", retry the saved tokens at once instead.
 */
export function twitchSignIn(): Promise<void> {
  return invoke<undefined>('twitch_sign_in')
}

/**
 * Forget the Twitch tokens, chat and events (and cancel a pending code); when
 * the credential store refuses, the state reads "sign-out-failed".
 */
export function twitchSignOut(): Promise<void> {
  return invoke<undefined>('twitch_sign_out')
}

/** Call `cb` on every Twitch state change; resolves to the unsubscribe function. */
export function onTwitchState(cb: (state: TwitchState) => void): Promise<UnlistenFn> {
  return listen<TwitchState>('twitch-state', (event) => cb(event.payload))
}

/**
 * The backend's current Code snapshot, or null while the Code engine is still starting (a
 * `code-changed` follows once it is up); rejects with the backend's message.
 */
export function codeSnapshot(): Promise<CodeSnapshotReply> {
  return invoke<CodeSnapshotReply>('code_snapshot')
}

/** Call `cb` on every Code change (a payload-less event); resolves to the unsubscribe function. */
export function onCodeChanged(cb: () => void): Promise<UnlistenFn> {
  return listen<null>('code-changed', () => cb())
}
