import type { TwitchEvent } from '../api'
import { Notice } from './Notice'

/**
 * The event list. A stand-in until @crawfordyoung/ui ships its feed event row
 * (component-library#191); swapping that in changes only this file. It fills its
 * slot (a flex column of bounded height) and owns any scrolling inside it.
 */
export function EventList({ events }: { events: TwitchEvent[] }) {
  return (
    // Never taller than the slot: a placeholder too long for it clips instead of
    // pushing the panel or the page.
    <div className="min-h-0 flex-1 overflow-hidden">
      <Notice title="Events appear here">
        {`${events.length} ${events.length === 1 ? 'event' : 'events'} so far`}
      </Notice>
    </div>
  )
}
