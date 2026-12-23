import { Button } from '@crawfordyoung/ui'
import { TriangleAlert } from 'lucide-react'
import { obsDismissDrop } from '../api'
import { CommandAlert } from './CommandAlert'
import { useCommand } from './useCommand'

/**
 * The stream ended and no stop was seen: stays until dismissed or a new stream. A failed
 * command's `message` takes the place of the explanation, since a line of its own under the
 * alarm would push the output buttons out of view.
 */
export function DropAlarm({ message = null }: { message?: string | null }) {
  const { error, run } = useCommand()
  const failure = error ?? message
  return (
    <div className="flex shrink-0 items-center gap-4">
      <TriangleAlert aria-hidden className="size-9 shrink-0 text-destructive-text" />
      <div className="min-w-0 flex-1 text-xl">
        <p role="alert">
          <strong className="block text-2xl text-destructive-text">Stream dropped</strong>
          {failure === null && 'It ended and no stop was seen.'}
        </p>
        {failure !== null && <CommandAlert>{failure}</CommandAlert>}
      </div>
      <Button
        size="touch"
        variant="outline"
        className="min-w-40 text-xl"
        onClick={() => run(obsDismissDrop())}
      >
        Dismiss
      </Button>
    </div>
  )
}
