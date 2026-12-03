import type { TwitchChatMessage } from '../api'
import { Notice } from './Notice'

/**
 * The chat list. A stand-in until @crawfordyoung/ui ships its live-follow feed
 * (component-library#191); swapping that in changes only this file.
 */
export function ChatList({ chat }: { chat: TwitchChatMessage[] }) {
  return (
    <Notice title="Chat appears here">
      {`${chat.length} ${chat.length === 1 ? 'message' : 'messages'} so far`}
    </Notice>
  )
}
