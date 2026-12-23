// edge-deck#150: a covered disc leaves the dense layout's hit-test grid before it looks for a
// spot, so its own old place never counts against it.
import { describe, expect, it } from 'vitest'
import type { Island } from '../types'
import { DENSE_COLLIDE_GAP_PX, layoutWeb, type Point } from './layout'
import { BLOCKED_TAG, nodeKey, nodeSizePx } from './rules'

const LEAVES = 25

/** A root titled `title` with leaves enough for a dense web. */
const island = (title: string): Island => ({
  sessionId: 's-1',
  startedAtMs: null,
  sessionCostUsd: null,
  agents: Array.from({ length: LEAVES + 1 }, (_, i) => ({
    id: i + 1,
    parent: i === 0 ? null : 1,
    kind: 'subagent',
    role: i === 0 ? title : 'worker',
    chargeKey: null,
    name: null,
    state: 'working',
    costUsd: null,
    contextPct: null,
    depth: i === 0 ? 0 : 1,
    focus: null,
  })),
  edges: Array.from({ length: LEAVES }, (_, i) => ({ parent: 1, child: i + 2, kind: 'dispatch' })),
})

const key = (id: number): string => nodeKey('s-1', id)

describe('a disc a longer root name now covers', () => {
  it('may take a spot that overlaps the one it leaves', () => {
    const size = nodeSizePx(1, true)
    // Far apart, but for agent 2 just past the right end of a short name's room (120 half wide).
    const previous = new Map<string, Point>(
      island('ab').agents.map((a) => [key(a.id), { x: 200 * a.id, y: 0 }]),
    )
      .set(key(1), { x: 0, y: 0 })
      .set(key(2), { x: 120 + size / 2 + 2, y: 120 })
    const [layout] = layoutWeb([island('a much longer synthetic title')], {
      dense: true,
      tag: BLOCKED_TAG,
      previous,
    })
    const was = previous.get(key(2)) as Point
    const now = layout?.positions.get(key(2)) as Point
    const moved = Math.hypot(now.x - was.x, now.y - was.y)
    expect(moved).toBeGreaterThan(0)
    // Still counted where it was, it could only take a spot a whole disc and gap away.
    expect(moved).toBeLessThan(size + DENSE_COLLIDE_GAP_PX)
  })
})
