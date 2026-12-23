import { Button } from '@crawfordyoung/ui'
import { TriangleAlert } from 'lucide-react'
import { obsDismissDrop } from '../api'
import { CommandAlert } from './CommandAlert'
import { useCommand } from './useCommand'

/** The stream ended and nobody asked it to: stays until dismissed or a new stream. */
export function DropAlarm() {
  const { error, run } = useCommand()
  return (
    <>
      {/* Unboxed: with a refusal under it too, a box's padding would make the controls scroll. */}
      <div className="flex shrink-0 items-center gap-4">
        <TriangleAlert aria-hidden className="size-9 shrink-0 text-destructive-text" />
        <p role="alert" className="flex-1 text-xl">
          <strong className="block text-2xl text-destructive-text">Stream dropped</strong>
          It ended without being stopped here or in OBS.
        </p>
        <Button
          size="touch"
          variant="outline"
          className="min-w-40 text-xl"
          onClick={() => run(obsDismissDrop())}
        >
          Dismiss
        </Button>
      </div>
      {error !== null && <CommandAlert>{error}</CommandAlert>}
    </>
  )
}
