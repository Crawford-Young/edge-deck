import type { ObsState } from '../api'

/** What is true of a live stream; every flag is false when not live. */
export interface StreamFlags {
  /** Going out as far as OBS knows: connected, not reconnecting, not stalled. */
  live: boolean
  /** The link to OBS dropped mid-stream; the stream itself may be fine. */
  lost: boolean
  /** OBS lost the streaming server and is trying to get it back. */
  reconnecting: boolean
  /** Live with nothing being sent. */
  stalled: boolean
  /** Dropped frames are above the backend's threshold. */
  dropping: boolean
  micMuted: boolean
}

/** The one reading of the stream's state, shared by the rail and the Stream setup. */
export function streamFlags({
  connection,
  streaming,
  reconnecting,
  health,
  mic,
}: ObsState): StreamFlags {
  const linked = streaming && connection === 'connected'
  const stalled = linked && (health?.stalled ?? false)
  return {
    live: linked && !reconnecting && !stalled,
    lost: streaming && !linked,
    reconnecting: linked && reconnecting,
    stalled,
    dropping: linked && health !== null && health.droppedPct > health.droppedWarnPct,
    micMuted: linked && (mic?.muted ?? false),
  }
}
