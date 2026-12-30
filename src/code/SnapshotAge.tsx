import { age } from './format'
import { useNow } from './useNow'

/** How old the data on screen is. Its own clock, so a tick re-renders only this line. */
export function SnapshotAge({ readAtMs }: { readAtMs: number }) {
  const now = useNow()
  return (
    <p className="shrink-0 text-muted-foreground">
      Showing data read <span className="font-mono tabular-nums">{age(now - readAtMs)}</span> ago
    </p>
  )
}
