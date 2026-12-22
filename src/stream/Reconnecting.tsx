import { WifiOff } from 'lucide-react'

/** Over a feed kept through an outage: what it shows is old, and it resumes on its own. */
export function Reconnecting({ message }: { message: string }) {
  return (
    <div
      role="status"
      className="flex shrink-0 items-center gap-3 rounded-lg border border-warning px-4 py-2 text-xl"
    >
      <WifiOff aria-hidden className="size-6 shrink-0 text-warning" />
      <span className="font-semibold text-warning">Reconnecting</span>
      <span className="min-w-0 truncate text-muted-foreground">{message}</span>
    </div>
  )
}
