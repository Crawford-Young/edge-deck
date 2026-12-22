import { Button } from '@crawfordyoung/ui'
import { useEffect, useRef, useState, type ComponentProps } from 'react'

/** How long a first tap stays armed for the second. */
export const CONFIRM_MS = 4000

/** A second tap this soon after the first is a bounce or a double tap, not an answer. */
const BOUNCE_MS = 400

/**
 * A touch-sized button that acts only on a second tap within `CONFIRM_MS`: the first turns
 * it red and swaps `label` for `again`, then it reverts on its own. Taps within `BOUNCE_MS`
 * of the first do nothing.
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
  const armedAt = useRef(0)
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
      onClick={({ nativeEvent: { timeStamp } }) => {
        // When the taps happened, not when a busy page got to them.
        if (armed && timeStamp - armedAt.current < BOUNCE_MS) return
        armedAt.current = timeStamp
        // The confirming tap disarms at once, whatever comes of it.
        setArmed(!armed)
        if (armed) onConfirm()
      }}
    >
      {armed ? again : label}
    </Button>
  )
}
