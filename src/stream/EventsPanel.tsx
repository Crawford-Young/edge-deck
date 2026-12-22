import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { twitchSignOut, type TwitchAuth, type TwitchState } from '../api'
import { Panel } from '../code/Panel'
import { CommandAlert } from './CommandAlert'
import { ConfirmButton } from './ConfirmButton'
import { EventList } from './EventList'
import { Reconnecting } from './Reconnecting'
import { isChatRefusal, Refusals } from './Refusals'
import { SIGN_OUT_FAILED, TwitchSignIn } from './TwitchSignIn'
import { useCommand } from './useCommand'

/** Sign-in states that may hold saved tokens and have no sign-out of their own. */
const SIGN_OUT_STATES: ReadonlySet<TwitchAuth['status']> = new Set(['unavailable', 'pending'])

/**
 * The account and its touch-sized Sign out, which takes two taps. It sits at the end of what
 * it belongs to, scrolling with it, so it takes no room from the events. The padding keeps
 * the button's 4px focus ring inside the scroller, which clips. `failed` scrolls it back into
 * view, since the pinned alert takes its room from the scroller.
 */
function SignOutRow({
  failed,
  onSignOut,
  children,
}: {
  failed: boolean
  onSignOut: () => void
  children?: ReactNode
}) {
  const row = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (failed) row.current?.scrollIntoView({ block: 'nearest' })
  }, [failed])
  return (
    <div ref={row} className="mt-3 flex items-center justify-between gap-4 p-1">
      {children || <span />}
      <ConfirmButton
        label="Sign out"
        again="Tap again to sign out"
        variant="outline"
        className="shrink-0"
        onConfirm={onSignOut}
      />
    </div>
  )
}

/** Whether Twitch is unavailable with events already read, which stay in view. */
const keepsEvents = ({ auth, events }: TwitchState) =>
  auth.status === 'unavailable' && events.length > 0

/**
 * Follows, subs, raids and bits once signed in, with the account and its sign-out after them;
 * the sign-in state until then, with the same sign-out while a sign-in may be saved
 * (unavailable, or a code pending). While Twitch is unavailable, events already read stay,
 * under a Reconnecting strip. With events showing, the panel body holds still and `EventList`
 * fills what the strip leaves, owning the scrolling; the refusals scroll with its events. A rejected sign-out is pinned
 * under the body, in view wherever that is scrolled to.
 */
function Events({ twitch }: { twitch: TwitchState }) {
  const { auth } = twitch
  const { error, run } = useCommand()
  const signOut = () => run(twitchSignOut())
  const lost = keepsEvents(twitch)
  const showing = auth.status === 'signed-in' || lost
  return (
    <Panel
      title="Events"
      scroll={!showing}
      footer={error !== null && <CommandAlert>{`${SIGN_OUT_FAILED}: ${error}`}</CommandAlert>}
    >
      {showing ? (
        <div className="flex h-full flex-col gap-4">
          {auth.status === 'unavailable' && <Reconnecting message={auth.message} />}
          <div className="flex min-h-0 flex-1 flex-col">
            <EventList
              events={twitch.events}
              notice={<Refusals refused={twitch.refused.filter((r) => !isChatRefusal(r))} />}
            >
              <SignOutRow failed={error !== null} onSignOut={signOut}>
                {auth.status === 'signed-in' && (
                  <p className="min-w-0 truncate text-xl text-muted-foreground">
                    Signed in as <span className="font-semibold text-foreground">{auth.login}</span>
                  </p>
                )}
              </SignOutRow>
            </EventList>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <TwitchSignIn auth={auth} />
          {SIGN_OUT_STATES.has(auth.status) && (
            <SignOutRow failed={error !== null} onSignOut={signOut} />
          )}
        </div>
      )}
    </Panel>
  )
}

/**
 * The Events panel, keyed by state so a rejected sign-out's alert goes once the state moves on.
 * An outage that keeps the events shares the signed-in key, so the list holds its place.
 */
export function EventsPanel({ twitch }: { twitch: TwitchState }) {
  const key = keepsEvents(twitch) ? 'signed-in' : twitch.auth.status
  return <Events key={key} twitch={twitch} />
}
