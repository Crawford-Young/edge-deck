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
  'relative touch-pan-y overflow-y-auto rounded-lg focus-visible:outline-2 focus-visible:outline-transparent focus-visible:-outline-offset-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'

/** The row's label is one cut-off line in the library, so its text turns wrapping back on. */
const WRAP = 'whitespace-normal break-words'

/** Rows are not tappable, so a follow's can be under the library's 96px touch height. */
const COMPACT_ROW = '[&>[data-slot=list-row-main]]:min-h-12 [&>[data-slot=list-row-main]]:py-1'

/** A resub's "Tier N, M months: " from `eventsub.rs`, then the user's own message. */
const RESUB_MESSAGE = /^(Tier \S+, \d+ months?: )(.+)$/s

/** The detail, with a resub's message apart so it takes its own direction. */
function Detail({ event: { kind, detail } }: { event: TwitchEvent }) {
  const [, prefix, message] = (kind === 'resub' && RESUB_MESSAGE.exec(detail)) || []
  return (
    <span>
      {message === undefined ? (
        detail
      ) : (
        <>
          {prefix}
          <span dir="auto">{message}</span>
        </>
      )}
    </span>
  )
}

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
          <Detail event={event} />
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
      name={
        // Its own cut box, so a right-to-left name is cut at its end.
        <span dir="auto" className="inline-block max-w-full truncate align-bottom">
          {event.user}
        </span>
      }
      detail={<span className="text-muted-foreground">{KIND_LABELS.follow}</span>}
      timestamp={new Date(event.atMs)}
    />
  )
}

/**
 * Stream events as the library's `FeedEventRow`s, newest first, in two lists that scroll
 * apart: raids, gifts, subs, resubs and cheers fill the slot (a flex column of bounded
 * height), and follows have a box under them. That box is the same height with no follows as
 * with fifty, so follows arriving never move or cover another event. In a short panel it gives
 * way first: the first list keeps room for its empty line and the Sign out row (148px). `notice`
 * goes before the first list and `children` after it, both scrolling with it, so neither can
 * squeeze it. Each list is focusable so a keyboard can scroll it.
 */
export function EventList({
  events,
  notice,
  children,
}: {
  events: TwitchEvent[]
  notice?: ReactNode
  children?: ReactNode
}) {
  const follows = events.filter((event) => event.kind === 'follow')
  const major = events.filter((event) => event.kind !== 'follow')
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div
        tabIndex={0}
        role="group"
        aria-label="Recent events"
        className={`min-h-37 flex-1 ${SCROLLER}`}
      >
        <div className="flex flex-col gap-4">
          {notice}
          {major.length === 0 ? (
            <Notice title="No raids, subs or bits yet" />
          ) : (
            <ul className="flex flex-col gap-2">
              {major.map((event) => (
                <li key={event.id}>
                  <MajorRow event={event} />
                </li>
              ))}
            </ul>
          )}
        </div>
        {children}
      </div>
      <div className="flex min-h-0 flex-col border-t border-border pt-3">
        <div
          tabIndex={0}
          role="group"
          aria-label="Recent follows"
          // 160px leaves four whole rows above, and ends mid-row to show that it scrolls.
          className={`h-40 min-h-0 ${SCROLLER}`}
        >
          {follows.length === 0 ? (
            <p className="text-xl text-muted-foreground">No follows yet</p>
          ) : (
            <ul className="flex flex-col">
              {follows.map((event) => (
                <li key={event.id}>
                  <FollowRow event={event} />
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}
