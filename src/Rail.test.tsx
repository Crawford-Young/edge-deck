import { badgeVariants } from '@crawfordyoung/ui'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ObsHealth, ObsState } from './api'
import { Rail } from './Rail'

const idle: ObsState = {
  connection: 'connected',
  streaming: false,
  streamDropped: false,
  reconnecting: false,
  recording: false,
  streamPending: null,
  recordPending: null,
  refusal: null,
  scenes: [],
  programScene: null,
  mic: { name: 'Mic Placeholder', muted: false },
  desktop: null,
  health: null,
}
const health: ObsHealth = {
  cpuPct: 3,
  renderMs: 1,
  renderSkippedPct: 0,
  droppedPct: 0,
  droppedWarnPct: 1,
  bitrateKbps: 6000,
  stalled: false,
  uptimeMs: 60_000,
}
const muted = { name: 'Mic Placeholder', muted: true }
const live = (extra: Partial<ObsState> = {}): ObsState => ({
  ...idle,
  streaming: true,
  health,
  ...extra,
})

describe('Rail', () => {
  it('is a navigation landmark named Setups with a Stream and a Code control', () => {
    render(<Rail obs={idle} selected="code" onSelect={() => {}} />)
    const nav = screen.getByRole('navigation', { name: 'Setups' })
    expect(nav).toContainElement(screen.getByRole('radio', { name: 'Stream' }))
    expect(nav).toContainElement(screen.getByRole('radio', { name: 'Code' }))
  })

  it('is one single-choice radiogroup named Setup, each setup a 96px touch target', () => {
    render(<Rail obs={idle} selected="code" onSelect={() => {}} />)
    const group = screen.getByRole('radiogroup', { name: 'Setup' })
    for (const name of ['Stream', 'Code']) {
      const item = screen.getByRole('radio', { name })
      expect(group).toContainElement(item)
      // 96px = Tailwind h-24 / min-w-24 (happy-dom has no layout; real size is live QA).
      expect(item).toHaveClass('h-24', 'min-w-24')
    }
    expect(screen.queryByRole('toolbar')).toBeNull()
  })

  it('marks only the selected setup as checked', () => {
    render(<Rail obs={idle} selected="stream" onSelect={() => {}} />)
    expect(screen.getByRole('radio', { name: 'Stream' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Code' })).not.toBeChecked()
  })

  it('reports a tap on the other setup', () => {
    const onSelect = vi.fn()
    render(<Rail obs={idle} selected="code" onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('radio', { name: 'Stream' }))
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('stream')
  })

  it('ignores a re-tap of the selected setup', () => {
    const onSelect = vi.fn()
    render(<Rail obs={idle} selected="code" onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('radio', { name: 'Code' }))
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('has the group itself cancel a re-tap, so no empty selection reaches the rail', () => {
    render(<Rail obs={idle} selected="code" onSelect={() => {}} />)
    // fireEvent returns false when the click's default was prevented.
    expect(fireEvent.click(screen.getByRole('radio', { name: 'Code' }))).toBe(false)
  })

  it('fills the checked setup with the system highlight in forced colours', () => {
    render(<Rail obs={idle} selected="code" onSelect={() => {}} />)
    expect(screen.getByRole('radio', { name: 'Code' })).toHaveClass(
      'forced-colors:aria-checked:bg-[color:Highlight]',
      'forced-colors:aria-checked:text-[color:HighlightText]',
    )
  })

  it('shows the clock', () => {
    render(<Rail obs={idle} selected="code" onSelect={() => {}} />)
    expect(document.querySelector('nav time')).not.toBeNull()
  })
  describe('stream status', () => {
    const show = (obs: ObsState, selected: 'code' | 'stream' = 'code') => {
      const r = render(<Rail obs={obs} selected={selected} onSelect={() => {}} />)
      return { ...r, status: screen.getByRole('status', { name: 'Stream status' }) }
    }
    const texts = (status: HTMLElement) => [...status.children].map((tile) => tile.textContent)

    it('is a live region inside the rail, empty while not live', () => {
      const { status } = show(idle)
      expect(screen.getByRole('navigation', { name: 'Setups' })).toContainElement(status)
      expect(status).toBeEmptyDOMElement()
    })

    it.each(['code', 'stream'] as const)('shows Live while live on the %s setup', (setup) => {
      expect(texts(show(live(), setup).status)).toEqual(['Live'])
    })

    it.each<[string, ObsState, string[]]>([
      ['the mic is muted', live({ mic: muted }), ['Live', 'Mic muted']],
      ['frames drop', live({ health: { ...health, droppedPct: 2 } }), ['Live', 'Dropping frames']],
      ['nothing is sent', live({ health: { ...health, stalled: true } }), ['Not sending']],
      ['OBS reconnects', live({ reconnecting: true }), ['Reconnecting']],
      ['OBS is lost', { ...live(), connection: 'off', mic: null, health: null }, ['Lost OBS']],
      [
        'everything is wrong',
        live({
          reconnecting: true,
          mic: muted,
          health: { ...health, stalled: true, droppedPct: 2 },
        }),
        ['Reconnecting', 'Not sending', 'Dropping frames', 'Mic muted'],
      ],
    ])('says so when %s', (_, obs, expected) => {
      expect(texts(show(obs).status)).toEqual(expected)
    })

    it('has no alarm while not live, whatever OBS says', () => {
      const { status } = show({
        ...idle,
        mic: muted,
        health: { ...health, stalled: true, droppedPct: 9 },
      })
      expect(status).toBeEmptyDOMElement()
    })

    it.each<[string, ObsState, 'warning' | 'destructive']>([
      ['Live', live(), 'destructive'],
      ['Not sending', live({ health: { ...health, stalled: true } }), 'destructive'],
      ['Reconnecting', live({ reconnecting: true }), 'warning'],
      ['Lost OBS', { ...live(), connection: 'connecting' }, 'warning'],
      ['Dropping frames', live({ health: { ...health, droppedPct: 2 } }), 'warning'],
      ['Mic muted', live({ mic: muted }), 'warning'],
    ])('tones "%s" as the Stream setup does', (text, obs, variant) => {
      const tile = within(show(obs).status).getByText(text)
      const tone = badgeVariants({ variant })
        .split(' ')
        .filter((t) => t.includes(variant) && !t.startsWith('hover:'))
      for (const t of tone) expect(tile).toHaveClass(t)
    })

    it('sets an alarm apart from Live by an icon too, since both can be red', () => {
      const { status, rerender } = show(live())
      expect(status.querySelector('svg')).toBeNull()
      rerender(
        <Rail
          obs={live({ health: { ...health, stalled: true } })}
          selected="code"
          onSelect={() => {}}
        />,
      )
      expect(status.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    })

    it('raises a destructive "Stream dropped" with an icon, on every setup and OBS or not', () => {
      for (const connection of ['connected', 'off'] as const) {
        for (const selected of ['code', 'stream'] as const) {
          const dropped = live({ connection, streaming: false, streamDropped: true })
          const { status, unmount } = show(dropped, selected)
          expect(texts(status)).toEqual(['Stream dropped'])
          expect(status.firstElementChild).toHaveClass('bg-destructive')
          expect(status.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
          unmount()
        }
      }
    })

    it('adds no control to the rail', () => {
      show(live({ mic: muted, streamDropped: true }))
      expect(screen.queryAllByRole('button')).toEqual([])
      expect(screen.getAllByRole('radio')).toHaveLength(2)
    })
  })
})
