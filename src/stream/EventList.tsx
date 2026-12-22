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

const KIND_LABELS: Record<TwitchEventKind, string> = {
  follow: 'Follow',
  sub: 'New sub',
  gift: 'Gift',
  resub: 'Resub',
  raid: 'Raid',
  cheer: 'Cheer',
}

/** The focus ring is inset because the panel body clips at the same edge. */
const SCROLLER =
  'relative touch-pan-y overflow-y-auto rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'

/** The row's label is one cut-off line in the library, so its text turns wrapping back on. */
const WRAP = 'whitespace-normal break-words'

/** Rows are not tappable, so a follow's can be under the library's 96px touch height. */
const COMPACT_ROW = '[&>[data-slot=list-row-main]]:min-h-12 [&>[data-slot=list-row-main]]:py-1'

/** A raid, gift, sub, resub or cheer: who in large type, then the kind and all of the detail. */
function MajorRow({ event }: { event: TwitchEvent }) {
  const Icon = ICONS[event.kind]
  return (
    <FeedEventRow
      size="touch"
      className="bg-surface-raised"
      icon={<Icon aria-hidden="true" className="text-accent-text" />}
      name={<span className={`text-2xl ${WRAP}`}>{event.user}</span>}
      detail={
        <span className={`block text-xl ${WRAP}`}>
          <span className="font-semibold text-accent-text">{KIND_LABELS[event.kind]}</span>{' '}
          <span>{event.detail}</span>
        </span>
      }
      timestamp={new Date(event.atMs)}
    />
  )
}

/** A follow on one quiet line. Its detail only repeats the kind, so it isn't shown. */
function FollowRow({ event }: { event: TwitchEvent }) {
  const Icon = ICONS.follow
  return (
    <FeedEventRow
      size="touch"
      className={COMPACT_ROW}
      icon={<Icon aria-hidden="true" className="text-muted-foreground" />}
      name={<span>{event.user}</span>}
      detail={<span className="text-muted-foreground">{KIND_LABELS.follow}</span>}
      timestamp={new Date(event.atMs)}
    />
  )
}

/**
 * Stream events as the library's `FeedEventRow`s, newest first, in two lists so that a burst
 * of follows can't push anything else out of view: raids, gifts, subs, resubs and cheers fill
 * the slot (a flex column of bounded height), and follows keep to a bounded list under them,
 * with more room while there is nothing else to show. Each scrolls on its own, focusable so a
 * keyboard can scroll it. `children` follow the first list, scrolling with it.
 */
export function EventList({ events, children }: { events: TwitchEvent[]; children?: ReactNode }) {
  const follows = events.filter((event) => event.kind === 'follow')
  const major = events.filter((event) => event.kind !== 'follow')
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div
        tabIndex={0}
        role="group"
        aria-label="Recent events"
        className={`min-h-0 flex-1 ${SCROLLER}`}
      >
        {major.length === 0 ? (
          <Notice title={follows.length === 0 ? 'No events yet' : 'No raids, subs or bits yet'} />
        ) : (
          <ul className="flex flex-col gap-2">
            {major.map((event) => (
              <li key={event.id}>
                <MajorRow event={event} />
              </li>
            ))}
          </ul>
        )}
        {children}
      </div>
      {follows.length > 0 && (
        <div className="flex shrink-0 flex-col border-t border-border pt-4">
          <div
            tabIndex={0}
            role="group"
            aria-label="Recent follows"
            // 168px and 360px end mid-row, so a longer list shows that it scrolls.
            className={`${major.length === 0 ? 'max-h-90' : 'max-h-42'} ${SCROLLER}`}
          >
            <ul className="flex flex-col">
              {follows.map((event) => (
                <li key={event.id}>
                  <FollowRow event={event} />
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  )
}
