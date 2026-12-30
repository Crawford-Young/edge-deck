import { Badge } from '@crawfordyoung/ui'
import { ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { focusTerminal, openUrl } from '../api'
import { age } from './format'
import { Panel } from './Panel'
import type { Wait } from './types'
import { useNow } from './useNow'

const UNKNOWN = '—'

const LAST = Number.MAX_SAFE_INTEGER

/** Longest wait first; a wait with no start time last. */
function longestFirst(a: Wait, b: Wait): number {
  return (a.sinceMs ?? LAST) - (b.sinceMs ?? LAST)
}

const ROW = 'flex min-h-24 w-full items-center gap-4 rounded-lg border border-border p-4 text-left'

// A row with nothing to open stays flat on the panel; a tappable one stands out from it and
// answers hover and press. The focus ring is inset: a row spans the panel's scroller, which
// would clip one outside it. Forced colours drop the ring (a box shadow) and paint the
// transparent outline instead.
const TAPPABLE =
  'bg-background transition-colors hover:bg-surface-raised active:border-accent active:bg-accent-subtle outline-transparent focus-visible:outline-2 focus-visible:outline-transparent focus-visible:-outline-offset-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'

const TERMINAL_FAILED = 'Could not bring that terminal forward'
const PAGE_FAILED = 'Could not open that page'

function Row({ wait, now }: { wait: Wait; now: number }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <div className="flex items-baseline justify-between gap-3">
        {/* A long name is cut to one line with an ellipsis; a screen reader still gets all of it. */}
        <span className="flex min-w-0 items-baseline gap-3">
          <span dir="auto" className="min-w-0 truncate text-[26px] font-semibold">
            {wait.label}
          </span>
          {wait.source === 'cloud' && (
            <Badge asChild variant="outline" className="text-lg">
              <span>cloud</span>
            </Badge>
          )}
        </span>
        <span className="shrink-0 whitespace-nowrap font-mono text-2xl font-semibold tabular-nums text-warning">
          {wait.sinceMs === null ? UNKNOWN : age(now - wait.sinceMs)}
        </span>
      </div>
      <span dir="auto" className="text-[22px] text-muted-foreground wrap-anywhere">
        {wait.waitingFor ?? UNKNOWN}
      </span>
    </div>
  )
}

/** Tells namesakes apart. A cloud wait's `sinceMs` moves while it waits, so it is left out there. */
const rowId = (w: Wait): string =>
  w.source === 'cloud' ? `cloud:${w.url}` : `local:${w.focus?.sessionId}:${w.sinceMs}:${w.label}`

/** What a tap on the row does: bring a local terminal forward, or open a cloud page; null = none. */
const tapOf = (wait: Wait): { run: () => Promise<void>; failure: string } | null => {
  const { focus, url } = wait
  if (focus !== null) return { run: () => focusTerminal(focus), failure: TERMINAL_FAILED }
  if (wait.source === 'cloud' && url !== null)
    return { run: () => openUrl(url), failure: PAGE_FAILED }
  return null
}

export interface NeedsYouPanelProps {
  waits: readonly Wait[]
  /** No snapshot yet: say so rather than that nothing needs you. */
  loading?: boolean
  /** The read failed with no snapshot: say so; `waits` is then no answer. */
  unread?: boolean
  /** No cloud roster was ever read: with no rows, only the local zero is known. */
  cloudUnread?: boolean
}

export function NeedsYouPanel({
  waits,
  loading = false,
  unread = false,
  cloudUnread = false,
}: NeedsYouPanelProps) {
  const now = useNow()
  const [failed, setFailed] = useState<{ row: string; message: string } | null>(null)
  const sorted = [...waits].sort(longestFirst)
  // The alert belongs to its row. Cleared, not hidden, so a later wait cannot bring it back.
  if (failed !== null && !sorted.some((w) => rowId(w) === failed.row)) setFailed(null)
  const partial = cloudUnread && waits.length === 0
  const empty = loading
    ? 'Loading…'
    : unread
      ? 'Waits not read'
      : partial
        ? 'No local waits · cloud not read'
        : 'Nothing needs you'

  return (
    <Panel
      title="Needs you"
      count={
        !loading &&
        !unread &&
        !partial && <span className="font-mono tabular-nums">{waits.length}</span>
      }
      footer={
        failed !== null && (
          <p role="alert" className="text-xl text-destructive-text">
            {failed.message}
          </p>
        )
      }
    >
      {sorted.length === 0 ? (
        <p className="text-xl text-muted-foreground">{empty}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {sorted.map((w, i) => {
            const tap = tapOf(w)
            return (
              <li key={`${i}-${w.label}`}>
                {tap === null ? (
                  <div className={ROW}>
                    <Row wait={w} now={now} />
                  </div>
                ) : (
                  <button
                    type="button"
                    className={`${ROW} ${TAPPABLE}`}
                    onClick={() => {
                      tap.run().then(
                        () => setFailed(null),
                        () => setFailed({ row: rowId(w), message: tap.failure }),
                      )
                    }}
                  >
                    <Row wait={w} now={now} />
                    <ChevronRight aria-hidden="true" className="size-8 shrink-0" />
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </Panel>
  )
}
