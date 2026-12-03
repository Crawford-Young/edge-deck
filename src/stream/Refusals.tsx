import type { TwitchRefusal } from '../api'

/** The EventSub type that feeds the Chat panel; every other one feeds Events. */
export const CHAT_SUBSCRIPTION = 'channel.chat.message'

const FEED: Record<string, string> = {
  [CHAT_SUBSCRIPTION]: 'Chat',
  'channel.follow': 'Follows',
  'channel.subscribe': 'Subs',
  'channel.subscription.gift': 'Gift subs',
  'channel.subscription.message': 'Resubs',
  'channel.raid': 'Raids',
  'channel.cheer': 'Bits',
}

/** Why a feed stays empty: one line per subscription Twitch refused. */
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
