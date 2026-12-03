import type { AgentState, CloudIsland, CloudNode, CloudStatus, GraphAgent, Island } from '../types'

const CLOUD_STATE: Record<CloudStatus, AgentState> = {
  working: 'working',
  blocked: 'needs_you',
  'review-ready': 'idle',
  completed: 'done',
  failed: 'done',
}

/** The local agent state a cloud status reads as, for the shared look rules (labels, counts). */
export const cloudState = (status: CloudStatus): AgentState => CLOUD_STATE[status]

/** A cloud node as a local agent, for the shared look rules; no cost, context or focus. */
export const asAgent = (node: CloudNode, parent: number | null): GraphAgent => ({
  id: node.id,
  parent,
  kind: 'cloud',
  role: node.title,
  chargeKey: null,
  name: null,
  state: cloudState(node.status),
  costUsd: null,
  contextPct: null,
  depth: node.depth,
  focus: null,
})

/** A cloud island in the local island's shape, so the shared layout (`layoutWeb`) places it. */
export const asIsland = (island: CloudIsland): Island => {
  const parentOf = new Map(island.edges.map((e) => [e.child, e.parent]))
  return {
    sessionId: island.sessionId,
    startedAtMs: null,
    sessionCostUsd: null,
    agents: island.nodes.map((n) => asAgent(n, parentOf.get(n.id) ?? null)),
    edges: island.edges.map((e) => ({ parent: e.parent, child: e.child, kind: 'spawn' })),
  }
}

/** Only what moves nodes: membership, depths, edges and the look. */
export const cloudLayoutKey = (islands: readonly CloudIsland[], dense: boolean): string =>
  JSON.stringify([
    dense,
    islands.map((i) => [
      i.sessionId,
      i.nodes.map((n) => [n.id, n.depth]),
      i.edges.map((e) => [e.parent, e.child]),
    ]),
  ])
