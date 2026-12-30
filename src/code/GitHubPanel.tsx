import { Badge, type BadgeProps } from '@crawfordyoung/ui'
import type { ReactNode } from 'react'
import type { Checks, GithubIssue, GithubStatus, PullRequest } from '../api'
import { Panel } from './Panel'
import { useGithub } from './useGithub'

const EMPTY: Record<GithubStatus, string> = {
  loading: 'Reading GitHub…',
  'gh-missing': 'GitHub CLI not found. Install gh to see PRs and issues.',
  'signed-out': 'Not signed in to GitHub. Run gh auth login.',
  error: "Couldn't reach GitHub. Retrying.",
  ok: 'No open PRs or in-progress issues',
}

const MISSING = 'Some PRs or issues are missing: GitHub only answered in part.'

const BADGE = 'h-9 px-4 text-xl'

type CheckStyle = { label: string; variant: NonNullable<BadgeProps['variant']> }

const CHECKS: Record<Exclude<Checks, 'none'>, CheckStyle> = {
  failing: { label: 'Checks failing', variant: 'destructive' },
  passing: { label: 'Checks passing', variant: 'success' },
  pending: { label: 'Checks pending', variant: 'secondary' },
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function CheckBadge({ checks }: { checks: Checks }) {
  if (checks === 'none') return null
  const { label, variant } = CHECKS[checks]
  return (
    <Badge variant={variant} className={BADGE}>
      {label}
    </Badge>
  )
}

function Row({ item, children }: { item: PullRequest | GithubIssue; children?: ReactNode }) {
  return (
    <li className="flex min-h-24 flex-col justify-center gap-2 rounded-lg border border-border bg-background p-4">
      <div className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 font-mono text-[22px] tabular-nums text-muted-foreground">
          <span className="min-w-0 truncate">{item.repo}</span>
          <span className="shrink-0">{`#${item.number}`}</span>
        </span>
        <div className="flex shrink-0 gap-2">{children}</div>
      </div>
      <span className="truncate text-[22px]">{item.title}</span>
    </li>
  )
}

/** Open PRs with their checks, then in-progress issues, from the GitHub refresher. */
export function GitHubPanel() {
  const { status, prs, issues, prTotal, issueTotal, partial } = useGithub()
  const listed = status === 'ok' && prs.length + issues.length > 0
  const count = status === 'ok' && (
    <span className="font-mono tabular-nums normal-case">
      {`${plural(prTotal, 'PR', 'PRs')} · ${plural(issueTotal, 'issue', 'issues')}`}
    </span>
  )
  const footer = listed && partial && (
    <p role="status" className="shrink-0 text-xl text-muted-foreground">
      {MISSING}
    </p>
  )
  return (
    <Panel title="GitHub" count={count} footer={footer}>
      {listed ? (
        <ul className="flex flex-col gap-3">
          {prs.map((pr) => (
            <Row key={`pr ${pr.repo}#${pr.number}`} item={pr}>
              {pr.draft && (
                <Badge variant="outline" className={BADGE}>
                  Draft
                </Badge>
              )}
              <CheckBadge checks={pr.checks} />
            </Row>
          ))}
          {issues.map((issue) => (
            <Row key={`issue ${issue.repo}#${issue.number}`} item={issue} />
          ))}
        </ul>
      ) : (
        <p role={partial ? 'status' : undefined} className="text-xl text-muted-foreground">
          {partial ? MISSING : EMPTY[status]}
        </p>
      )}
    </Panel>
  )
}
