import type { TwitchEvent } from '../api'
import { Notice } from './Notice'

/**
 * The event list. A stand-in until @crawfordyoung/ui ships its feed event row
 * (component-library#191); swapping that in changes only this file.
 */
export function EventList({ events }: { events: TwitchEvent[] }) {
  return (
    <Notice title="Events appear here">
      {`${events.length} ${events.length === 1 ? 'event' : 'events'} so far`}
    </Notice>
  )
}
