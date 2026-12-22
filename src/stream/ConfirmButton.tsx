import { Button } from '@crawfordyoung/ui'
import { useEffect, useState, type ComponentProps } from 'react'

/** How long a first tap stays armed for the second. */
export const CONFIRM_MS = 4000

/**
 * A touch-sized button that acts only on a second tap within `CONFIRM_MS`: the first turns
 * it red and swaps `label` for `again`, then it reverts on its own.
 */
export function ConfirmButton({
  label,
  again,
  variant,
  className,
  onConfirm,
}: {
  label: string
  again: string
  variant?: ComponentProps<typeof Button>['variant']
  className: string
  onConfirm: () => void
}) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => setArmed(false), CONFIRM_MS)
    return () => clearTimeout(timer)
  }, [armed])
  return (
    <Button
      size="touch"
      variant={armed ? 'destructive' : variant}
      className={`text-xl ${className}`}
      onClick={() => {
        // The confirming tap disarms at once, whatever comes of it.
        setArmed(!armed)
        if (armed) onConfirm()
      }}
    >
      {armed ? again : label}
    </Button>
  )
}
