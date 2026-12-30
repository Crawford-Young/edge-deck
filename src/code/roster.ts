import type { CloudData } from './types'

/** No roster was ever read, so the cloud's counts and waits are unknown, not zero. */
export const neverRead = ({ status, writtenAtMs }: CloudData): boolean =>
  writtenAtMs === null && (status === 'off' || status === 'unavailable')
