import { useState } from 'react'

/** Runs a backend command and keeps the message of a rejected one until the next run. */
export function useCommand() {
  const [error, setError] = useState<string | null>(null)
  const run = (command: Promise<void>) => {
    setError(null)
    command.catch((e: unknown) => setError(String(e)))
  }
  return { error, run }
}
