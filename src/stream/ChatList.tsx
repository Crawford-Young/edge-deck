import { LiveFeed } from '@crawfordyoung/ui'
import { AtSign } from 'lucide-react'
import type { TwitchChatMessage } from '../api'
import { readableNameColor } from './nameColor'
import { Notice } from './Notice'

// The library sits short content at the bottom, like a chat; an empty state reads from the top.
const EMPTY_AT_TOP = '[&>[data-slot=live-feed-content]]:mt-0'

// Every line keeps the bar's room, so a mention's text sits on the same edge as the rest.
const LINE = 'border-l-4 pl-3 text-3xl break-words'

/**
 * Live chat, oldest at the top and newest at the bottom, in the library's `LiveFeed`: it
 * follows new messages until scrolled up, then offers "Back to live". It fills its slot
 * (a flex column of bounded height) and its log owns the scrolling. The log stays mounted
 * while empty so a screen reader hears the first message arrive. A message naming the
 * signed-in user carries an accent bar, an @ icon and words for a screen reader; it gets no
 * tint, since name colours are only checked against the panel's own background.
 */
export function ChatList({ chat }: { chat: TwitchChatMessage[] }) {
  return (
    <LiveFeed
      size="touch"
      aria-label="Chat messages"
      className="flex-1"
      viewportProps={{ className: `touch-pan-y ${chat.length === 0 ? EMPTY_AT_TOP : ''}` }}
    >
      {chat.length === 0 ? (
        <Notice title="No chat yet" />
      ) : (
        <ul className="flex flex-col gap-2 pb-2">
          {chat.map((message) => (
            <li
              key={message.id}
              className={`${LINE} ${message.mention ? 'border-accent' : 'border-transparent'}`}
            >
              {message.mention && (
                <>
                  <AtSign aria-hidden className="mr-2 inline size-7 align-[-0.15em] text-accent" />
                  <span className="sr-only">Mentions you:</span>{' '}
                </>
              )}
              <bdi className="font-semibold" style={{ color: readableNameColor(message.color) }}>
                {message.user}
              </bdi>{' '}
              <span dir="auto">{message.text}</span>
            </li>
          ))}
        </ul>
      )}
    </LiveFeed>
  )
}
