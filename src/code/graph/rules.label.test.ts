import { describe, expect, it } from 'vitest'
import {
  DENSE_ALL_LABELS_ZOOM,
  LABEL_FONT_PX,
  MIN_LABEL_SCREEN_PX,
  denseLabel,
  labelScale,
} from './rules'

describe('label size constants', () => {
  it("are today's 18px font and a 16px on-screen minimum", () => {
    expect(LABEL_FONT_PX).toBe(18)
    expect(MIN_LABEL_SCREEN_PX).toBe(16)
  })
})

describe('labelScale', () => {
  it('is exactly 1 at the threshold zoom', () => {
    expect(labelScale(MIN_LABEL_SCREEN_PX / LABEL_FONT_PX)).toBe(1)
  })

  it.each([0.9, 1, 2.5])('is 1 above the threshold (zoom %f)', (zoom) => {
    expect(labelScale(zoom)).toBe(1)
  })

  it.each([0.1, 0.25, 0.5, 0.8])(
    'below the threshold makes the on-screen size exactly the minimum (zoom %f)',
    (zoom) => {
      const scale = labelScale(zoom)
      expect(scale).toBeGreaterThan(1)
      expect(scale).toBeCloseTo(16 / (18 * zoom), 10)
      expect(18 * zoom * scale).toBeCloseTo(16, 10)
    },
  )
})

/** The largest zoom still under the all-labels threshold, as far as a test can tell. */
const BELOW = DENSE_ALL_LABELS_ZOOM - 1e-9

describe('DENSE_ALL_LABELS_ZOOM', () => {
  it('is 16/18: the zoom at which an 18px label is already 16px on screen', () => {
    expect(DENSE_ALL_LABELS_ZOOM).toBe(16 / 18)
    expect(LABEL_FONT_PX * DENSE_ALL_LABELS_ZOOM).toBeCloseTo(MIN_LABEL_SCREEN_PX, 10)
  })

  it('is where labels stop being enlarged: natural size from it, enlarged just below it', () => {
    expect(labelScale(DENSE_ALL_LABELS_ZOOM)).toBe(1)
    expect(labelScale(BELOW)).toBeGreaterThan(1)
  })
})

describe('denseLabel', () => {
  it.each([
    // A root is named at every zoom, and says it needs you wherever its name shows.
    [0, false, 'working', 0.1, 'name'],
    [0, false, 'idle', BELOW, 'name'],
    [0, true, 'done', DENSE_ALL_LABELS_ZOOM, 'name'],
    [0, false, 'needs_you', 0.1, 'name-and-tag'],
    [0, false, 'needs_you', BELOW, 'name-and-tag'],
    [0, false, 'needs_you', DENSE_ALL_LABELS_ZOOM, 'name-and-tag'],
    // A hub is named from the threshold, not below it.
    [1, true, 'working', 1 / 3, 'none'],
    [1, true, 'working', BELOW, 'none'],
    [2, true, 'needs_you', BELOW, 'none'],
    [1, true, 'working', DENSE_ALL_LABELS_ZOOM, 'name'],
    [2, true, 'done', 2, 'name'],
    [2, true, 'needs_you', DENSE_ALL_LABELS_ZOOM, 'name-and-tag'],
    // A leaf is never named; a needs-you leaf has only the ring's needs-you state.
    [3, false, 'working', 0.1, 'none'],
    [3, false, 'idle', BELOW, 'none'],
    [3, false, 'needs_you', BELOW, 'none'],
    [3, false, 'working', DENSE_ALL_LABELS_ZOOM, 'none'],
    [3, false, 'needs_you', DENSE_ALL_LABELS_ZOOM, 'none'],
    [3, false, 'needs_you', 2.5, 'none'],
  ] as const)('depth %i, hub %s, %s, at zoom %f shows %s', (depth, hub, state, zoom, shown) => {
    expect(denseLabel(depth, hub, state, zoom)).toBe(shown)
  })
})
