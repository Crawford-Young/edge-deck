import type { TwitchChatMessage } from '../api'
import { Notice } from './Notice'

/**
 * The chat list. A stand-in until @crawfordyoung/ui ships its live-follow feed
 * (component-library#191); swapping that in changes only this file. It fills its
 * slot (a flex column of bounded height) and owns any scrolling inside it.
 */
export function ChatList({ chat }: { chat: TwitchChatMessage[] }) {
  return (
    // Never taller than the slot: a placeholder too long for it clips instead of
    // pushing the panel or the page.
    <div className="min-h-0 flex-1 overflow-hidden">
      <Notice title="Chat appears here">
        {`${chat.length} ${chat.length === 1 ? 'message' : 'messages'} so far`}
      </Notice>
    </div>
  )
}
