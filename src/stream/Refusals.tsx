import type { TwitchRefusal } from '../api'

/** The EventSub types behind the Chat panel; every other one feeds Events. */
const CHAT: Record<string, string> = {
  'channel.chat.message': 'Chat',
  'channel.chat.message_delete': 'Message deletes',
  'channel.chat.clear_user_messages': 'User clears',
  'channel.chat.clear': 'Chat clears',
}

const FEED: Record<string, string> = {
  ...CHAT,
  'channel.follow': 'Follows',
  'channel.subscribe': 'Subs',
  'channel.subscription.gift': 'Gift subs',
  'channel.subscription.message': 'Resubs',
  'channel.raid': 'Raids',
  'channel.cheer': 'Bits',
}

/** Whether a refusal belongs to the Chat panel. */
export const isChatRefusal = ({ subscription }: TwitchRefusal) => subscription in CHAT

/** Why a feed gets nothing: one line per subscription Twitch refused or revoked. */
export function Refusals({ refused }: { refused: TwitchRefusal[] }) {
  if (refused.length === 0) return null
  return (
    <ul className="flex flex-col gap-2 text-xl text-warning">
      {refused.map(({ subscription, reason }) => (
        <li key={subscription}>{`${FEED[subscription] ?? subscription} won't show: ${reason}`}</li>
      ))}
    </ul>
  )
}
