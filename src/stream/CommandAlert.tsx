/** A rejected command's message, announced when it appears. */
export function CommandAlert({ children }: { children: string }) {
  return (
    <p role="alert" className="text-xl text-destructive-text">
      {children}
    </p>
  )
}
