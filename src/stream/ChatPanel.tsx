import type { TwitchState } from '../api'
import { Panel } from '../code/Panel'
import { ChatList } from './ChatList'
import { CHAT_SUBSCRIPTION, Refusals } from './Refusals'
import { TwitchSignIn } from './TwitchSignIn'

/**
 * Live Twitch chat once signed in; the sign-in state until then. Signed in, the
 * panel body holds still and `ChatList` fills the slot under the refusals,
 * owning its own scroller.
 */
export function ChatPanel({ twitch }: { twitch: TwitchState }) {
  const { auth } = twitch
  return (
    <Panel title="Chat" scroll={auth.status !== 'signed-in'}>
      {auth.status === 'signed-in' ? (
        <div className="flex h-full flex-col gap-4">
          <Refusals refused={twitch.refused.filter((r) => r.subscription === CHAT_SUBSCRIPTION)} />
          <div className="flex min-h-0 flex-1 flex-col">
            <ChatList chat={twitch.chat} />
          </div>
        </div>
      ) : (
        <TwitchSignIn auth={auth} />
      )}
    </Panel>
  )
}
