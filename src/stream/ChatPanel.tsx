import type { TwitchState } from '../api'
import { Panel } from '../code/Panel'
import { ChatList } from './ChatList'
import { Reconnecting } from './Reconnecting'
import { isChatRefusal, Refusals } from './Refusals'
import { TwitchSignIn } from './TwitchSignIn'

/**
 * Live Twitch chat once signed in; the sign-in state until then. While Twitch is
 * unavailable, chat already read stays, under a Reconnecting strip. With chat
 * showing, the panel body holds still and `ChatList` fills the slot under the
 * notices, owning its own scroller.
 */
export function ChatPanel({ twitch }: { twitch: TwitchState }) {
  const { auth } = twitch
  const lost = auth.status === 'unavailable' && twitch.chat.length > 0
  const showing = auth.status === 'signed-in' || lost
  return (
    <Panel title="Chat" scroll={!showing}>
      {showing ? (
        <div className="flex h-full flex-col gap-4">
          {lost && <Reconnecting message={auth.message} />}
          <Refusals refused={twitch.refused.filter(isChatRefusal)} />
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
