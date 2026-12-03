import type { TwitchState } from '../api'
import { Panel } from '../code/Panel'
import { ChatList } from './ChatList'
import { TwitchSignIn } from './TwitchSignIn'

/** Live Twitch chat once signed in; the sign-in state until then. */
export function ChatPanel({ twitch }: { twitch: TwitchState }) {
  return (
    <Panel title="Chat">
      {twitch.auth.status === 'signed-in' ? (
        <ChatList chat={twitch.chat} />
      ) : (
        <TwitchSignIn auth={twitch.auth} />
      )}
    </Panel>
  )
}
