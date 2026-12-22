import { Button } from '@crawfordyoung/ui'
import type { ReactNode } from 'react'
import { twitchSignOut, type TwitchAuth, type TwitchState } from '../api'
import { Panel } from '../code/Panel'
import { CommandAlert } from './CommandAlert'
import { EventList } from './EventList'
import { CHAT_SUBSCRIPTION, Refusals } from './Refusals'
import { SIGN_OUT_FAILED, TwitchSignIn } from './TwitchSignIn'
import { useCommand } from './useCommand'

/** Sign-in states that may hold saved tokens and have no sign-out of their own. */
const SIGN_OUT_STATES: ReadonlySet<TwitchAuth['status']> = new Set(['unavailable', 'pending'])

/**
 * The top row: `children` on the left, the touch-sized Sign out on the right; a rejected
 * sign-out says so under them until the next tap. The padding keeps the button's 4px focus
 * ring inside the panel body, which clips.
 */
function SignOutRow({ children }: { children?: ReactNode }) {
  const { error, run } = useCommand()
  return (
    <div className="flex shrink-0 flex-col gap-4 p-1">
      <div className="flex items-center justify-between gap-4">
        {children ?? <span />}
        <Button
          size="touch"
          variant="outline"
          className="shrink-0 text-xl"
          onClick={() => run(twitchSignOut())}
        >
          Sign out
        </Button>
      </div>
      {error !== null && <CommandAlert>{`${SIGN_OUT_FAILED}: ${error}`}</CommandAlert>}
    </div>
  )
}

/**
 * Follows, subs, raids and bits once signed in, under the account and its sign-out;
 * the sign-in state until then, with the same sign-out while a sign-in may be
 * saved (unavailable, or a code pending). Signed in, the panel body holds still
 * and `EventList` fills the slot under the refusals, owning its own scroller.
 */
export function EventsPanel({ twitch }: { twitch: TwitchState }) {
  const { auth } = twitch
  return (
    <Panel title="Events" scroll={auth.status !== 'signed-in'}>
      {auth.status === 'signed-in' ? (
        <div className="flex h-full flex-col gap-4">
          <SignOutRow>
            <p className="min-w-0 truncate text-xl text-muted-foreground">
              Signed in as <span className="font-semibold text-foreground">{auth.login}</span>
            </p>
          </SignOutRow>
          <Refusals refused={twitch.refused.filter((r) => r.subscription !== CHAT_SUBSCRIPTION)} />
          <div className="flex min-h-0 flex-1 flex-col">
            <EventList events={twitch.events} />
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {/* Keyed by state, so a rejected sign-out's alert goes once the state moves on. */}
          {SIGN_OUT_STATES.has(auth.status) && <SignOutRow key={auth.status} />}
          <TwitchSignIn auth={auth} />
        </div>
      )}
    </Panel>
  )
}
