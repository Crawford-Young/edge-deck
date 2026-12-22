import { FeedEventRow } from '@crawfordyoung/ui'
import { Gem, Gift, Heart, Repeat, Star, Users, type LucideProps } from 'lucide-react'
import type { ComponentType, ReactNode } from 'react'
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

/** The kind in words: the icon is decorative, and a detail like "Tier 1" doesn't say it. */
const KIND_LABELS: Record<TwitchEventKind, string> = {
  follow: 'Follow',
  sub: 'New sub',
  gift: 'Gifted subs',
  resub: 'Resub',
  raid: 'Raid',
  cheer: 'Cheer',
}

/**
 * Stream events, newest first, as the library's `FeedEventRow`s (kind icon, who, what,
 * and a ticking age). Rows are not tappable. It fills its slot (a flex column of bounded
 * height) and owns the scrolling, focusable so a keyboard can scroll it; its focus ring is
 * inset because the panel body clips at the same edge. `children` follow the events, scrolling
 * with them.
 */
export function EventList({ events, children }: { events: TwitchEvent[]; children?: ReactNode }) {
  return (
    <div
      tabIndex={0}
      role="group"
      aria-label="Recent events"
      className="relative min-h-0 flex-1 touch-pan-y overflow-y-auto rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
                  name={
                    <>
                      <span className="sr-only">{KIND_LABELS[event.kind]}: </span>
                      <span>{event.user}</span>
                    </>
                  }
                  detail={event.detail}
                  timestamp={new Date(event.atMs)}
                />
              </li>
            )
          })}
        </ul>
      )}
      {children}
    </div>
  )
}
