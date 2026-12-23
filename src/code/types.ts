export type SessionKind = 'interactive' | 'background'

/** The session whose terminal `focusTerminal` brings forward. */
export interface FocusTarget {
  pid: number
  sessionId: string
  title: string
  kind: SessionKind
}

/** An agent's state, as strate-core serialises it. */
export type AgentState = 'working' | 'needs_you' | 'idle' | 'done'

/** Where a wait comes from: this PC's sessions, or the cloud roster. */
export type WaitSource = 'local' | 'cloud'

/** One wait on the user; null fields are unknown, never zero. */
export interface Wait {
  label: string
  waitingFor: string | null
  sinceMs: number | null
  /** Always null on a cloud wait. */
  focus: FocusTarget | null
  source: WaitSource
  /** A cloud wait's claude.ai page, for `openUrl`; null on a local one or with none. */
  url: string | null
}

/** The oldest live root's start and $, plus totals. */
export interface HeaderData {
  startedAtMs: number | null
  sessionCostUsd: number | null
  todayUsd: number
  liveAgents: number
  needYou: number
}

export interface GraphAgent {
  id: number
  parent: number | null
  /** orchestrator | subagent | teammate */
  kind: string
  role: string | null
  chargeKey: string | null
  name: string | null
  state: AgentState
  costUsd: number | null
  contextPct: number | null
  /** Steps from the island's root orchestrator, which is 0. */
  depth: number
  focus: FocusTarget | null
}

export interface GraphEdge {
  parent: number
  child: number
  kind: string
}

/** One live root session's tree: running agents and finished (`done`) workers. */
export interface Island {
  sessionId: string
  startedAtMs: number | null
  sessionCostUsd: number | null
  agents: GraphAgent[]
  edges: GraphEdge[]
}

/** A cloud session's status, as the roster buckets it. */
export type CloudStatus = 'working' | 'blocked' | 'review-ready' | 'completed' | 'failed'

/** One cloud session; the roster carries no cost or context. */
export interface CloudNode {
  /** Stable across roster rewrites; never reused. */
  id: number
  title: string
  status: CloudStatus
  model: string | null
  /** Its claude.ai page; null when the roster gives none (not tappable). */
  url: string | null
  /** Steps from the island's top-level session, which is 0. */
  depth: number
}

export interface CloudEdge {
  parent: number
  child: number
}

/** One top-level cloud session and every session under it, finished ones too. */
export interface CloudIsland {
  /** The top-level session's id. */
  sessionId: string
  nodes: CloudNode[]
  edges: CloudEdge[]
}

/**
 * The roster's state. "off": no read yet (or the lane is off), so the
 * islands are empty. "unavailable": the last read failed, `reason` says why,
 * and the islands are the last good roster's. "stale": the roster's
 * `writtenAtMs` is 30 minutes old or more.
 */
export type CloudRosterStatus = 'ok' | 'stale' | 'unavailable' | 'off'

/** The cloud company, read from its roster; separate from this PC's sessions. */
export interface CloudData {
  status: CloudRosterStatus
  reason: string | null
  writtenAtMs: number | null
  /** Sessions not completed or failed, across every island. */
  liveCloud: number
  /** In roster order of their top-level sessions. */
  islands: CloudIsland[]
}

/** The `code_snapshot` command's reply: null while the Code engine is still starting. */
export type CodeSnapshotReply = CodeSnapshot | null

/** The `code_snapshot` command's document. */
export interface CodeSnapshot {
  /** One island per live root session, oldest first. */
  graphs: Island[]
  /** Every wait on the user, local and cloud, longest first. */
  needsYou: Wait[]
  header: HeaderData
  cloud: CloudData
}
