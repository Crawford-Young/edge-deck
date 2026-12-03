import { describe, expect, it } from 'vitest'
import type { CloudIsland, CloudStatus } from '../types'
import { asIsland, cloudLayoutKey, cloudState } from './cloudLayout'
import { layoutWeb } from './layout'
import { nodeKey } from './rules'

const cloudIsland: CloudIsland = {
  sessionId: 'cloud-a',
  nodes: [
    { id: 1, title: 'Director', status: 'working', model: 'model-x', url: null, depth: 0 },
    { id: 2, title: 'Worker one', status: 'blocked', model: null, url: null, depth: 1 },
    { id: 3, title: 'Worker two', status: 'failed', model: null, url: null, depth: 1 },
  ],
  edges: [
    { parent: 1, child: 2 },
    { parent: 1, child: 3 },
  ],
}

describe('asIsland', () => {
  it('keeps the session, every node id and depth, and the parent-to-child edges', () => {
    const island = asIsland(cloudIsland)
    expect(island.sessionId).toBe('cloud-a')
    expect(island.agents.map((a) => [a.id, a.depth])).toEqual([
      [1, 0],
      [2, 1],
      [3, 1],
    ])
    expect(island.edges.map((e) => [e.parent, e.child])).toEqual([
      [1, 2],
      [1, 3],
    ])
  })

  it('gives each node its parent from the edges, and none to the top-level session', () => {
    const parents = asIsland(cloudIsland).agents.map((a) => a.parent)
    expect(parents).toEqual([null, 1, 1])
  })

  it('carries no cost, context or terminal focus', () => {
    for (const a of asIsland(cloudIsland).agents) {
      expect(a.costUsd).toBeNull()
      expect(a.contextPct).toBeNull()
      expect(a.focus).toBeNull()
    }
  })

  it('lays out through the shared layout, one position per node', () => {
    const [placed] = layoutWeb([asIsland(cloudIsland)])
    expect([...(placed?.positions.keys() ?? [])].sort()).toEqual(
      [1, 2, 3].map((id) => nodeKey('cloud-a', id)).sort(),
    )
  })
})

describe('cloudState', () => {
  it('maps a blocked session to needing the user and finished ones to done', () => {
    const states = (['working', 'blocked', 'review-ready', 'completed', 'failed'] as const).map(
      (s: CloudStatus) => cloudState(s),
    )
    expect(states).toEqual(['working', 'needs_you', 'idle', 'done', 'done'])
  })
})

describe('cloudLayoutKey', () => {
  it('changes with membership, depth, edges or the look, not with a status or title', () => {
    const base = cloudLayoutKey([cloudIsland], false)
    const retitled: CloudIsland = {
      ...cloudIsland,
      nodes: cloudIsland.nodes.map((n) => ({ ...n, title: 'x', status: 'completed' as const })),
    }
    expect(cloudLayoutKey([retitled], false)).toBe(base)
    expect(cloudLayoutKey([cloudIsland], true)).not.toBe(base)
    const grown: CloudIsland = {
      ...cloudIsland,
      nodes: [
        ...cloudIsland.nodes,
        { id: 4, title: 'W', status: 'working', model: null, url: null, depth: 2 },
      ],
    }
    expect(cloudLayoutKey([grown], false)).not.toBe(base)
    expect(cloudLayoutKey([{ ...cloudIsland, edges: [] }], false)).not.toBe(base)
  })
})
