import { Badge, type BadgeProps } from '@crawfordyoung/ui'

type Variant = NonNullable<BadgeProps['variant']>

// Each variant's resting fill, repeated as its hover fill. Empty where the library sets no hover.
// Written out in full so Tailwind finds the classes.
const HELD: Record<Variant, string> = {
  default: 'hover:bg-primary',
  secondary: 'hover:bg-secondary',
  destructive: 'hover:bg-destructive',
  warning: 'hover:bg-warning',
  success: 'hover:bg-success',
  outline: '',
  'success-subtle': '',
  'warning-subtle': '',
  'destructive-subtle': '',
  'info-subtle': '',
}

/** A badge that is a label, not a control: a tap leaves hover set on the touch display. */
export function LabelBadge({
  variant,
  className = '',
  ...props
}: BadgeProps & { variant: Variant }) {
  return <Badge variant={variant} className={`${HELD[variant]} ${className}`} {...props} />
}
