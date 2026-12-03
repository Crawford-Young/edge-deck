import type { TwitchState } from '../api'
import { Panel } from '../code/Panel'
import { ChatList } from './ChatList'
import { CHAT_SUBSCRIPTION, Refusals } from './Refusals'
import { TwitchSignIn } from './TwitchSignIn'

/** Live Twitch chat once signed in; the sign-in state until then. */
export function ChatPanel({ twitch }: { twitch: TwitchState }) {
  return (
    <Panel title="Chat">
      {twitch.auth.status === 'signed-in' ? (
        <div className="flex flex-col gap-4">
          <Refusals refused={twitch.refused.filter((r) => r.subscription === CHAT_SUBSCRIPTION)} />
          <ChatList chat={twitch.chat} />
        </div>
      ) : (
        <TwitchSignIn auth={twitch.auth} />
      )}
    </Panel>
  )
}
