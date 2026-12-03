import { describe, expect, it } from 'vitest'
import { contrastRatio, readableNameColor } from './nameColor'

describe('contrastRatio', () => {
  it('is 21:1 for white on black, either way round', () => {
    expect(contrastRatio('#FFFFFF', '#000000')).toBeCloseTo(21, 5)
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5)
  })

  it('is 1:1 for a colour on itself', () => {
    expect(contrastRatio('#1E90FF', '#1E90FF')).toBeCloseTo(1, 5)
  })

  it('matches the WCAG figure for mid grey on white', () => {
    // #767676 is the classic lightest grey that still passes AA on white (4.54:1).
    expect(contrastRatio('#767676', '#FFFFFF')).toBeCloseTo(4.54, 2)
  })
})

describe('readableNameColor', () => {
  it('keeps a light chatter colour, which reads on the dark panel', () => {
    expect(readableNameColor('#00FF7F')).toBe('#00FF7F')
    expect(readableNameColor('#1E90FF')).toBe('#1E90FF')
  })

  it('drops a colour too dark to read on the dark panel', () => {
    expect(readableNameColor('#000000')).toBeUndefined()
    expect(readableNameColor('#0000FF')).toBeUndefined()
    expect(readableNameColor('#2E1A47')).toBeUndefined()
  })

  it('drops a colour just under AA (4.5:1), so pure red falls back', () => {
    expect(readableNameColor('#FF0000')).toBeUndefined()
  })

  it('keeps a colour just over AA (4.5:1) and drops one just under', () => {
    expect(contrastRatio('#FF2020', '#18181B')).toBeGreaterThan(4.5)
    expect(readableNameColor('#FF2020')).toBe('#FF2020')
    expect(contrastRatio('#FF0000', '#18181B')).toBeLessThan(4.5)
  })

  it('drops no colour and anything that is not #RRGGBB', () => {
    expect(readableNameColor(null)).toBeUndefined()
    expect(readableNameColor('')).toBeUndefined()
    expect(readableNameColor('#FFF')).toBeUndefined()
    expect(readableNameColor('red')).toBeUndefined()
    expect(readableNameColor('#GGGGGG')).toBeUndefined()
  })
})
