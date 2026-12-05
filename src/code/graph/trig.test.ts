import { describe, expect, it } from 'vitest'
import { GOLDEN_ANGLE } from './layout'
import { detCos, detSin } from './trig'

describe('detCos / detSin', () => {
  it('match Math.cos / Math.sin to 1e-9 over the angles the seed uses', () => {
    for (let i = 0; i < 400; i += 1) {
      const x = i * GOLDEN_ANGLE
      expect(detCos(x)).toBeCloseTo(Math.cos(x), 9)
      expect(detSin(x)).toBeCloseTo(Math.sin(x), 9)
    }
  })

  it('hit the exact origin values', () => {
    expect(detCos(0)).toBe(1)
    expect(detSin(0)).toBe(0)
  })
})
