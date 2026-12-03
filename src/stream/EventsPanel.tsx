import { Button } from '@crawfordyoung/ui'
import { twitchSignOut, type TwitchState } from '../api'
import { Panel } from '../code/Panel'
import { EventList } from './EventList'
import { CHAT_SUBSCRIPTION, Refusals } from './Refusals'
import { TwitchSignIn } from './TwitchSignIn'

/**
 * Follows, subs, raids and bits once signed in, under the account and its sign-out;
 * the sign-in state until then. Signed in, the panel body holds still and
 * `EventList` fills the slot under the refusals, owning its own scroller.
 */
export function EventsPanel({ twitch }: { twitch: TwitchState }) {
  const { auth } = twitch
  return (
    <Panel title="Events" scroll={auth.status !== 'signed-in'}>
      {auth.status === 'signed-in' ? (
        <div className="flex h-full flex-col gap-4">
          <div className="flex shrink-0 items-center justify-between gap-4">
            <p className="min-w-0 truncate text-xl text-muted-foreground">
              Signed in as <span className="font-semibold text-foreground">{auth.login}</span>
            </p>
            <Button
              size="touch"
              variant="outline"
              className="shrink-0 text-xl"
              onClick={() => void twitchSignOut()}
            >
              Sign out
            </Button>
          </div>
          <Refusals refused={twitch.refused.filter((r) => r.subscription !== CHAT_SUBSCRIPTION)} />
          <div className="flex min-h-0 flex-1 flex-col">
            <EventList events={twitch.events} />
          </div>
        </div>
      ) : (
        <TwitchSignIn auth={auth} />
      )}
    </Panel>
  )
}
