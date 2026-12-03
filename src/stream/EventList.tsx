import { FeedEventRow } from '@crawfordyoung/ui'
import { Gem, Gift, Heart, Repeat, Star, Users, type LucideProps } from 'lucide-react'
import type { ComponentType } from 'react'
import type { TwitchEvent, TwitchEventKind } from '../api'
import { Notice } from './Notice'

const ICONS: Record<TwitchEventKind, ComponentType<LucideProps>> = {
  follow: Heart,
  sub: Star,
  gift: Gift,
  resub: Repeat,
  raid: Users,
  cheer: Gem,
}

/**
 * Stream events, newest first, as the library's `FeedEventRow`s (kind icon, who, what,
 * and a ticking age). Rows are not tappable. It fills its slot (a flex column of bounded
 * height) and owns the scrolling, focusable so a keyboard can scroll it.
 */
export function EventList({ events }: { events: TwitchEvent[] }) {
  return (
    <div
      tabIndex={0}
      role="group"
      aria-label="Recent events"
      className="min-h-0 flex-1 touch-pan-y overflow-y-auto rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {events.length === 0 ? (
        <Notice title="No events yet" />
      ) : (
        <ul className="flex flex-col">
          {events.map((event) => {
            const Icon = ICONS[event.kind]
            return (
              <li key={event.id}>
                <FeedEventRow
                  size="touch"
                  icon={<Icon aria-hidden="true" />}
                  name={event.user}
                  detail={event.detail}
                  timestamp={new Date(event.atMs)}
                />
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
