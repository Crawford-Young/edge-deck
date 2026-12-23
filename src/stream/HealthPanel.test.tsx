import { badgeVariants } from '@crawfordyoung/ui'
import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { expectColourHeld } from '../../tests/badge'
import type { ObsConnection, ObsHealth, ObsState } from '../api'
import { HealthPanel } from './HealthPanel'

const health = (extra: Partial<ObsHealth> = {}): ObsHealth => ({
  cpuPct: 4.5,
  renderMs: 1.5,
  renderSkippedPct: 0,
  droppedPct: 0.2,
  droppedWarnPct: 1,
  bitrateKbps: 6000,
  stalled: false,
  uptimeMs: 3_723_000,
  ...extra,
})

const obs = (extra: Partial<ObsState> = {}): ObsState => ({
  connection: 'connected',
  streaming: true,
  streamDropped: false,
  reconnecting: false,
  recording: false,
  streamPending: null,
  recordPending: null,
  refusal: null,
  scenes: [],
  programScene: null,
  mic: null,
  desktop: null,
  health: health(),
  ...extra,
})

const show = (state: ObsState, viewers: number | null = 1234) => {
  render(<HealthPanel obs={state} viewers={viewers} />)
  return screen.getByRole('region', { name: 'Health' })
}

/** The value shown for the stat labelled `label`. */
const stat = (region: HTMLElement, label: string) => {
  const term = within(region).getByText(label, { selector: 'dt' })
  return term.closest('dl') as HTMLElement
}

const tokens = (variant: 'warning' | 'destructive') =>
  badgeVariants({ variant })
    .split(' ')
    .filter((t) => t.includes(variant) && !t.startsWith('hover:'))

describe('HealthPanel', () => {
  it('keeps both warning badges their colour under the mouse', () => {
    const region = show(obs({ health: health({ stalled: true, droppedPct: 5 }) }))
    expectColourHeld(within(region).getByText('Not sending'))
    expectColourHeld(within(region).getByText('Over 1%'))
  })

  it('is the Health region with its heading', () => {
    const region = show(obs())
    expect(within(region).getByRole('heading', { name: 'Health' })).toBeInTheDocument()
  })

  it.each<ObsConnection>(['off', 'auth-failed', 'connecting'])(
    'is empty while OBS is %s',
    (connection) => {
      const region = show(obs({ connection, health: null }))
      expect(within(region).getByText('No stats until OBS connects')).toBeInTheDocument()
      expect(region.querySelector('dl')).toBeNull()
    },
  )

  it('waits for the first sample of a connection', () => {
    const region = show(obs({ health: null }))
    expect(within(region).getByText('Waiting for the first OBS sample…')).toBeInTheDocument()
    expect(region.querySelector('dl')).toBeNull()
  })

  it('shows uptime, viewers, bitrate, dropped frames, CPU and render lag while live', () => {
    const region = show(obs())
    expect(region.querySelectorAll('dl')).toHaveLength(6)
    expect(stat(region, 'Uptime')).toHaveTextContent('1:02:03')
    expect(stat(region, 'Viewers')).toHaveTextContent('1,234')
    expect(stat(region, 'Bitrate')).toHaveTextContent('6,000 kb/s')
    expect(stat(region, 'Dropped frames')).toHaveTextContent('0.2%')
    expect(stat(region, 'CPU')).toHaveTextContent('4.5%')
  })

  it('shows render lag as the frames OBS missed rendering, with the average render time under it', () => {
    const region = show(obs({ health: health({ renderSkippedPct: 0.4, renderMs: 2.34 }) }))
    const lag = stat(region, 'Render lag')
    expect(within(lag).getByText('0.4%')).toBeInTheDocument()
    expect(lag).toHaveTextContent('Avg render 2.3 ms')
    expect(within(region).queryByText('Render time', { selector: 'dt' })).toBeNull()
  })

  it('shows a dash for viewers when Twitch has no count', () => {
    const region = show(obs(), null)
    expect(stat(region, 'Viewers')).toHaveTextContent('—')
  })

  it('says the stream stats wait for a stream when not live, and keeps CPU and render lag', () => {
    const region = show(obs({ streaming: false, health: health({ bitrateKbps: 0, uptimeMs: 0 }) }))
    for (const label of ['Uptime', 'Bitrate', 'Dropped frames'])
      expect(stat(region, label)).toHaveTextContent('Not live')
    expect(stat(region, 'CPU')).toHaveTextContent('4.5%')
    expect(stat(region, 'Render lag')).toHaveTextContent('0.0%')
    expect(stat(region, 'Render lag')).toHaveTextContent('Avg render 1.5 ms')
  })

  it("warns about dropped frames past the backend's threshold, in words and the warning tone", () => {
    const region = show(obs({ health: health({ droppedPct: 2.5, droppedWarnPct: 2 }) }))
    const dropped = stat(region, 'Dropped frames')
    const note = within(dropped).getByText('Over 2%')
    for (const t of tokens('warning')) expect(note.className).toContain(t)
  })

  it('marks a stalled bitrate in words and the destructive tone', () => {
    const region = show(obs({ health: health({ bitrateKbps: 0, stalled: true }) }))
    const bitrate = stat(region, 'Bitrate')
    expect(bitrate).toHaveTextContent('0 kb/s')
    expect(bitrate).toHaveClass('border-destructive')
    const note = within(bitrate).getByText('Not sending')
    for (const t of tokens('destructive')) expect(note.className).toContain(t)
  })

  it('leaves a bitrate of 0 plain until the backend calls it stalled', () => {
    const region = show(obs({ health: health({ bitrateKbps: 0 }) }))
    const bitrate = stat(region, 'Bitrate')
    expect(bitrate).not.toHaveClass('border-destructive')
    expect(within(bitrate).queryByText('Not sending')).toBeNull()
  })

  it('does not warn at or under the threshold, whatever the threshold is', () => {
    const region = show(obs({ health: health({ droppedPct: 2.5, droppedWarnPct: 3 }) }))
    expect(within(stat(region, 'Dropped frames')).queryByText(/^Over/)).toBeNull()
  })

  it('does not warn exactly at the threshold', () => {
    const region = show(obs({ health: health({ droppedPct: 1, droppedWarnPct: 1 }) }))
    expect(within(stat(region, 'Dropped frames')).queryByText(/^Over/)).toBeNull()
  })
})

describe('HealthPanel type', () => {
  it('keeps a five-digit bitrate on one line, its unit set smaller', () => {
    const region = show(obs({ health: health({ bitrateKbps: 12_000 }) }))
    const tile = stat(region, 'Bitrate')
    const unit = within(tile).getByText('kb/s')
    expect(unit).toHaveClass('text-xl')
    expect(unit.parentElement).toHaveClass('whitespace-nowrap', 'font-mono')
    expect(unit.parentElement?.textContent).toBe('12,000 kb/s')
  })

  it('sets every live tile value in mono tabular figures', () => {
    const region = show(obs())
    for (const label of ['Uptime', 'Viewers', 'Bitrate', 'Dropped frames', 'CPU', 'Render lag']) {
      const value = stat(region, label).querySelector('dt + dd > *')
      expect(value, label).toHaveClass('font-mono', 'tabular-nums')
    }
  })

  it('leaves "Not live" in the body font', () => {
    const region = show(obs({ streaming: false }))
    for (const note of within(region).getAllByText('Not live'))
      expect(note).not.toHaveClass('font-mono')
  })

  it('sets the average render time, not its caption, in mono tabular figures', () => {
    const region = show(obs())
    const value = within(region).getByText('1.5 ms')
    expect(value).toHaveClass('font-mono', 'tabular-nums')
    expect(value.parentElement).toHaveTextContent('Avg render 1.5 ms')
    expect(value.parentElement).not.toHaveClass('font-mono')
  })
})
