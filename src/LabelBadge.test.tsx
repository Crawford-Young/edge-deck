import type { BadgeProps } from '@crawfordyoung/ui'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { expectColourHeld } from '../tests/badge'
import { LabelBadge } from './LabelBadge'

// A Record, so a variant the library adds fails the typecheck until it is listed.
const VARIANTS: Record<NonNullable<BadgeProps['variant']>, true> = {
  default: true,
  secondary: true,
  destructive: true,
  warning: true,
  success: true,
  outline: true,
  'success-subtle': true,
  'warning-subtle': true,
  'destructive-subtle': true,
  'info-subtle': true,
}

const variants = Object.keys(VARIANTS) as (keyof typeof VARIANTS)[]

describe('LabelBadge', () => {
  it.each(variants)('holds the %s colour under the mouse', (variant) => {
    render(<LabelBadge variant={variant}>Sample</LabelBadge>)
    expectColourHeld(screen.getByText('Sample'))
  })

  it('keeps the classes and the element it is given', () => {
    render(
      <LabelBadge asChild variant="warning" className="text-base">
        <span>Sample</span>
      </LabelBadge>,
    )
    const badge = screen.getByText('Sample')
    expect(badge.tagName).toBe('SPAN')
    expect(badge).toHaveClass('bg-warning', 'text-base')
    expectColourHeld(badge)
  })
})
