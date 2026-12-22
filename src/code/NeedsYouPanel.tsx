import { Badge } from '@crawfordyoung/ui'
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

// The focus ring is inset: a row spans the panel's scroller, which would clip one outside it.
const ROW =
  'flex min-h-24 w-full flex-col justify-center gap-2 rounded-lg border border-border bg-background p-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'

const TERMINAL_FAILED = 'Could not bring that terminal forward'
const PAGE_FAILED = 'Could not open that page'

function Row({ wait, now }: { wait: Wait; now: number }) {
  return (
    <>
      <div className="flex items-baseline justify-between gap-3">
        <span className="flex items-baseline gap-3">
          <span className="text-[26px] font-semibold">{wait.label}</span>
          {wait.source === 'cloud' && (
            <Badge asChild variant="outline" className="text-lg">
              <span>cloud</span>
            </Badge>
          )}
        </span>
        <span className="font-mono text-2xl font-semibold tabular-nums text-warning">
          {wait.sinceMs === null ? UNKNOWN : age(now - wait.sinceMs)}
        </span>
      </div>
      <span className="text-[22px] text-muted-foreground">{wait.waitingFor ?? UNKNOWN}</span>
    </>
  )
}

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
}

export function NeedsYouPanel({ waits, loading = false }: NeedsYouPanelProps) {
  const now = useNow()
  const [failed, setFailed] = useState<string | null>(null)
  const sorted = [...waits].sort(longestFirst)

  return (
    <Panel title="Needs you" count={<span className="font-mono tabular-nums">{waits.length}</span>}>
      {sorted.length === 0 ? (
        <p className="text-xl text-muted-foreground">
          {loading ? 'Loading…' : 'Nothing needs you'}
        </p>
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
                    className={ROW}
                    onClick={() => {
                      tap.run().then(
                        () => setFailed(null),
                        () => setFailed(tap.failure),
                      )
                    }}
                  >
                    <Row wait={w} now={now} />
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {failed !== null && (
        <p role="alert" className="mt-3 text-xl text-destructive-text">
          {failed}
        </p>
      )}
    </Panel>
  )
}
