import type { ReactNode } from 'react'

/** A panel's stated empty or waiting state: what is going on, then what happens next. */
export function Notice({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <p className="text-2xl font-semibold">{title}</p>
      {children && <p className="text-xl text-muted-foreground">{children}</p>}
    </div>
  )
}
