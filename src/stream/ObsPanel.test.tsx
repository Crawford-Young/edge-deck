import { badgeVariants } from '@crawfordyoung/ui'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expectColourHeld } from '../../tests/badge'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ObsConnection, ObsHealth, ObsState } from '../api'
import * as api from '../api'
import { CONFIRM_MS } from './ConfirmButton'
import { ObsPanel } from './ObsPanel'

vi.mock('../api', () => ({
  obsSetScene: vi.fn(),
  obsSetMute: vi.fn(),
  obsStream: vi.fn(),
  obsRecord: vi.fn(),
  obsDismissDrop: vi.fn(),
}))

const idle = (connection: ObsConnection): ObsState => ({
  connection,
  streaming: false,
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
  health: null,
})

const live = (extra: Partial<ObsState> = {}): ObsState => ({
  ...idle('connected'),
  scenes: ['Scene Alpha', 'Scene Beta', 'Scene Gamma'],
  programScene: 'Scene Beta',
  mic: { name: 'Mic Placeholder', muted: false },
  desktop: { name: 'Desktop Placeholder', muted: false },
  ...extra,
})

const show = (obs: ObsState) => {
  const r = render(<ObsPanel obs={obs} />)
  return { ...r, region: screen.getByRole('region', { name: 'OBS' }) }
}

// 96px = Tailwind h-24 / min-h-24 (happy-dom has no layout; real size is live QA).
const TOUCH = /\b(min-)?h-24\b/

// The library's Badge carries tone only in its variant classes.
const tokens = (variant: 'warning' | 'destructive') =>
  badgeVariants({ variant })
    .split(' ')
    .filter((t) => t.includes(variant) && !t.includes('hover:'))

const health = (stalled: boolean): ObsHealth => ({
  cpuPct: 3,
  renderMs: 1,
  renderSkippedPct: 0,
  droppedPct: 0,
  droppedWarnPct: 1,
  bitrateKbps: stalled ? 0 : 6000,
  stalled,
  uptimeMs: 60_000,
})

/** The library's selected-toggle fill in forced colours. */
const FORCED_FILL = [
  'forced-colors:forced-color-adjust-none',
  'forced-colors:border-[color:Highlight]',
  'forced-colors:bg-[color:Highlight]',
  'forced-colors:text-[color:HighlightText]',
  'forced-colors:hover:bg-[color:Highlight]',
  'forced-colors:hover:text-[color:HighlightText]',
  'forced-colors:focus-visible:outline-[color:CanvasText]',
]

/** Past the 400 ms in which a second tap counts as a bounce. */
const settle = () => act(() => vi.advanceTimersByTime(500))

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  vi.mocked(api.obsSetScene).mockResolvedValue(undefined)
  vi.mocked(api.obsSetMute).mockResolvedValue(undefined)
  vi.mocked(api.obsStream).mockResolvedValue(undefined)
  vi.mocked(api.obsRecord).mockResolvedValue(undefined)
  vi.mocked(api.obsDismissDrop).mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ObsPanel', () => {
  it('is the OBS region with its heading', () => {
    const { region } = show(live())
    expect(within(region).getByRole('heading', { name: 'OBS' })).toBeInTheDocument()
  })

  it.each<[ObsConnection, RegExp]>([
    ['off', /No answer from OBS/],
    ['no-settings', /No link to OBS/],
    ['auth-failed', /OBS refused the password/],
    ['connecting', /Connecting to OBS/],
  ])('when %s it says so and offers no controls', (connection, text) => {
    const { region } = show(idle(connection))
    expect(within(region).getByText(text)).toBeInTheDocument()
    expect(within(region).queryAllByRole('button')).toEqual([])
  })

  // "off" also follows an OBS that holds the socket open and never answers.
  it('does not claim OBS is closed when it only went unanswered', () => {
    const { region } = show(idle('off'))
    expect(within(region).queryByText(/isn't running/)).toBeNull()
    expect(within(region).getByText(/closed or frozen/)).toBeInTheDocument()
  })

  it('does not claim OBS is closed when its settings are what failed', () => {
    const { region } = show(idle('no-settings'))
    expect(within(region).queryByText(/No answer|closed or frozen/)).toBeNull()
    expect(within(region).getByText(/WebSocket Server Settings/)).toBeInTheDocument()
  })

  it('names how each not-connected state recovers', () => {
    const off = show(idle('off'))
    expect(screen.getByText(/connects on its own/i)).toBeInTheDocument()
    off.unmount()
    show(idle('auth-failed'))
    expect(screen.getByText(/WebSocket Server Settings/)).toBeInTheDocument()
  })

  it.each<ObsConnection>(['off', 'no-settings', 'connecting'])(
    'says OBS was live, and that it reconnects, when the link drops mid-stream (%s)',
    (connection) => {
      const { region } = show({ ...idle(connection), streaming: true })
      expect(within(region).getByText('Lost OBS, was live')).toBeInTheDocument()
      expect(within(region).getByText(/reconnects on its own/i)).toBeInTheDocument()
      expect(within(region).queryByText(/No answer|Connecting to OBS|No link/)).toBeNull()
      // "Live" would claim more than is known.
      expect(within(region).queryByText('Live')).toBeNull()
      expect(within(region).queryAllByRole('button')).toEqual([])
    },
  )

  it('still names a refused password as the fix after a mid-stream drop', () => {
    const { region } = show({ ...idle('auth-failed'), streaming: true })
    expect(within(region).getByText('OBS refused the password')).toBeInTheDocument()
    expect(within(region).queryByText('Live')).toBeNull()
  })

  describe('scenes', () => {
    it('has one touch-sized button per scene, in the order given', () => {
      show(live())
      const group = screen.getByRole('group', { name: 'Scenes' })
      const buttons = within(group).getAllByRole('button')
      expect(buttons.map((b) => b.textContent)).toEqual([
        'Scene Alpha',
        'Scene Beta',
        'Scene Gamma',
      ])
      for (const b of buttons) expect(b.className).toMatch(TOUCH)
    })

    it('gives each scene name its own direction', () => {
      show(live({ scenes: ['Scene Alpha', 'הפסקה (BRB)'] }))
      for (const name of ['Scene Alpha', 'הפסקה (BRB)'])
        expect(screen.getByRole('button', { name })).toHaveAttribute('dir', 'auto')
    })

    it('marks only the program scene as pressed', () => {
      show(live())
      expect(screen.getByRole('button', { name: 'Scene Beta' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(screen.getByRole('button', { name: 'Scene Alpha' })).toHaveAttribute(
        'aria-pressed',
        'false',
      )
      expect(screen.getByRole('button', { name: 'Scene Gamma' })).toHaveAttribute(
        'aria-pressed',
        'false',
      )
    })

    it('tints and borders the program scene, leaving solid Emerald to Start stream', () => {
      show(live())
      const solid = /(^|\s)(hover:)?bg-(accent|primary)(\/\d+)?(\s|$)/
      const active = screen.getByRole('button', { name: 'Scene Beta' })
      expect(active).toHaveClass(
        'border',
        'border-accent',
        'bg-accent-subtle',
        'text-accent-subtle-foreground',
      )
      // Hover too: a tap leaves the pointer on the scene, which a refusal never makes active.
      const other = screen.getByRole('button', { name: 'Scene Alpha' })
      expect(other).not.toHaveClass('bg-accent-subtle')
      for (const scene of [active, other]) expect(scene.className).not.toMatch(solid)
      expect(screen.getByRole('button', { name: 'Start stream' }).className).toMatch(solid)
    })

    // Forced colours repaint the tint and the text, so the live scene is filled there, as the
    // library fills a selected toggle. Hover too, for the pointer a tap leaves behind.
    it('fills the program scene with Highlight in forced colours, and no other scene', () => {
      show(live())
      expect(screen.getByRole('button', { name: 'Scene Beta' })).toHaveClass(...FORCED_FILL)
      for (const name of ['Scene Alpha', 'Scene Gamma']) {
        expect(screen.getByRole('button', { name }).className).not.toContain('forced-colors:')
      }
    })

    it('switches scene on a tap', () => {
      show(live())
      fireEvent.click(screen.getByRole('button', { name: 'Scene Gamma' }))
      expect(api.obsSetScene).toHaveBeenCalledWith('Scene Gamma')
    })
  })

  describe('with many scenes', () => {
    const many = Array.from({ length: 40 }, (_, i) => `Scene ${i + 1}`)
    // happy-dom has no layout, so these pin the classes; the real fit is checked in a browser.
    const scroller = () =>
      screen.getByRole('button', { name: 'Scene 40' }).closest('.overflow-y-auto') as HTMLElement

    it('scrolls the scenes by themselves, leaving audio and output outside', () => {
      show(live({ scenes: many }))
      const list = scroller()
      expect(screen.getByRole('group', { name: 'Scenes' })).toBe(list)
      expect(list).toHaveClass('min-h-0', 'touch-pan-y')
      for (const name of ['Audio', 'Output'])
        expect(list).not.toContainElement(screen.getByRole('group', { name }))
      for (const scene of within(list).getAllByRole('button'))
        expect(scene.className).toMatch(TOUCH)
    })

    it('gives up height to audio and output, but never less than one row of scenes', () => {
      const { region } = show(live({ scenes: many }))
      const body = within(region).getByRole('group', { name: 'OBS' })
      expect(body.firstElementChild).toHaveClass('flex', 'h-full', 'flex-col')
      // 132px: the heading, its gap and one 96px scene.
      expect(scroller().parentElement).toHaveClass('flex', 'flex-col', 'min-h-33')
      for (const name of ['Audio', 'Output'])
        expect(screen.getByRole('group', { name }).parentElement).toHaveClass('shrink-0')
    })

    it("leaves room inside the scene scroller for the buttons' 4px focus rings", () => {
      show(live({ scenes: many }))
      expect(scroller()).toHaveClass('p-1', '-m-1')
    })

    it('keeps that room when focus scrolls a scene into view', () => {
      show(live({ scenes: many }))
      expect(scroller()).toHaveClass('scroll-py-1')
    })

    it('draws a scrollbar, so more scenes show however little height is left', () => {
      show(live({ scenes: many }))
      expect(scroller()).toHaveClass(
        '[scrollbar-width:thin]',
        '[scrollbar-color:rgb(var(--muted-foreground))_transparent]',
      )
    })
  })

  describe('keeping the live scene in view', () => {
    const many = Array.from({ length: 20 }, (_, i) => `Scene ${i + 1}`)
    const on = (n: number, extra: Partial<ObsState> = {}) =>
      live({ scenes: many, programScene: `Scene ${n}`, ...extra })
    const list = () => screen.getByRole('group', { name: 'Scenes' })

    /** The height of the scene list, which audio and the alert take from. */
    let listHeight = 228
    let observers: FakeResizeObserver[] = []
    class FakeResizeObserver {
      targets: Element[] = []
      constructor(readonly callback: () => void) {
        observers.push(this)
      }
      observe(target: Element) {
        this.targets.push(target)
      }
      disconnect() {
        this.targets = []
      }
    }
    const resize = (height: number) => {
      listHeight = height
      act(() => {
        for (const o of observers) if (o.targets.includes(list())) o.callback()
      })
    }
    /** A finger drag: the list moves and says so. */
    const drag = (to: number) => {
      list().scrollTop = to
      fireEvent.scroll(list())
    }

    // happy-dom has no layout, so this stands one in: a list at y=100, holding one 96px scene
    // every 108px inside 4px of padding.
    beforeEach(() => {
      listHeight = 228
      observers = []
      vi.stubGlobal('ResizeObserver', FakeResizeObserver)
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: Element,
      ) {
        const scroller = this.closest('[role="group"].overflow-y-auto') as HTMLElement | null
        if (scroller === this) return new DOMRect(0, 100, 600, listHeight)
        if (!scroller) return new DOMRect()
        const row = [...scroller.children].indexOf(this)
        return new DOMRect(4, 104 + row * 108 - scroller.scrollTop, 160, 96)
      })
    })
    afterEach(() => {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    })

    // Scene 10's row ends 1168px into the list's content, so the least scroll that shows it
    // whole, with 4px for its focus ring, is 848. Scene 2's row starts at 108.
    it('scrolls down to it when the list first appears', () => {
      show(on(10))
      expect(list().scrollTop).toBe(848)
    })

    it('follows a switch made in OBS, down and back up', () => {
      const { rerender } = show(on(1))
      expect(list().scrollTop).toBe(0)
      rerender(<ObsPanel obs={on(10)} />)
      expect(list().scrollTop).toBe(848)
      rerender(<ObsPanel obs={on(2)} />)
      expect(list().scrollTop).toBe(108)
    })

    it('holds still for a switch to a scene already wholly in view', () => {
      const { rerender } = show(on(1))
      rerender(<ObsPanel obs={on(2)} />)
      expect(list().scrollTop).toBe(0)
    })

    it('leaves the list where a finger put it while the live scene stays the same', () => {
      const { rerender } = show(on(10))
      list().scrollTop = 0
      rerender(<ObsPanel obs={on(10, { streaming: true, scenes: [...many] })} />)
      expect(list().scrollTop).toBe(0)
    })

    // The watcher's order on connect: the scene list first, mic and desktop after it.
    it('shows it again when audio inputs arrive and shorten the list', () => {
      listHeight = 334
      const { rerender } = show(on(10, { mic: null, desktop: null }))
      expect(list().scrollTop).toBe(742)
      rerender(<ObsPanel obs={on(10)} />)
      resize(228)
      expect(list().scrollTop).toBe(848)
    })

    it('shows it again when a refusal alert shortens the list', () => {
      const { rerender } = show(on(10))
      rerender(<ObsPanel obs={on(10, { refusal: 'Synthetic refusal' })} />)
      resize(184)
      expect(list().scrollTop).toBe(892)
    })

    it('follows it when OBS reorders the scenes around it', () => {
      const { rerender } = show(on(10))
      const moved = ['Scene 10', ...many.filter((s) => s !== 'Scene 10')]
      rerender(<ObsPanel obs={on(10, { scenes: moved })} />)
      // First in the list now: its top, less the ring's 4px, is at the list's top.
      expect(list().scrollTop).toBe(0)
    })

    it('follows it when scenes added above push it down', () => {
      const { rerender } = show(on(10))
      rerender(<ObsPanel obs={on(10, { scenes: ['Added 1', 'Added 2', ...many] })} />)
      expect(list().scrollTop).toBe(1064)
    })

    it.each<[string, (rerender: (ui: ReactElement) => void) => void]>([
      ['the list shrinks', () => resize(184)],
      [
        'the scenes change',
        (rerender) => rerender(<ObsPanel obs={on(10, { scenes: ['Added 1', ...many] })} />),
      ],
    ])('never pulls back a list the user scrolled away, when %s', (_, change) => {
      const { rerender } = show(on(10))
      drag(0)
      change(rerender)
      expect(list().scrollTop).toBe(0)
    })

    // A scroll event runs a frame after its write, by when the list may already be shorter.
    it('does not take the event from its own reveal for a user scrolling away', () => {
      show(on(10))
      listHeight = 184
      fireEvent.scroll(list())
      resize(184)
      expect(list().scrollTop).toBe(892)
    })

    // At 848 the scene has 4px to spare below it, and at 972 none above it is cut.
    it.each([
      ['1px cut off below', 843, 892],
      ['2px cut off below', 842, 842],
      ['1px cut off above', 977, 972],
      ['2px cut off above', 978, 978],
    ])('allows a late font one pixel and no more: %s', (_, dragged, after) => {
      show(on(10))
      drag(dragged)
      resize(184)
      expect(list().scrollTop).toBe(after)
    })

    it('counts a partly visible live scene as scrolled away', () => {
      show(on(10))
      drag(800)
      resize(184)
      expect(list().scrollTop).toBe(800)
    })

    it('keeps it in view again once the user scrolls back to it', () => {
      show(on(10))
      drag(0)
      drag(848)
      resize(184)
      expect(list().scrollTop).toBe(892)
    })

    it('still follows a switch after the user scrolled away', () => {
      const { rerender } = show(on(10))
      drag(0)
      rerender(<ObsPanel obs={on(12)} />)
      expect(list().scrollTop).toBe(1064)
    })

    it('leaves the list alone on a resize or a drag with no program scene', () => {
      show(on(10, { programScene: null }))
      drag(50)
      resize(184)
      expect(list().scrollTop).toBe(50)
    })

    it('stops watching the list once OBS disconnects', () => {
      const { rerender } = show(on(10))
      expect(observers.flatMap((o) => o.targets)).toEqual([list()])
      rerender(<ObsPanel obs={idle('connecting')} />)
      expect(observers.flatMap((o) => o.targets)).toEqual([])
    })

    it('scrolls once the scenes arrive after the program scene', () => {
      const { rerender } = show(on(10, { scenes: [] }))
      rerender(<ObsPanel obs={on(10)} />)
      expect(list().scrollTop).toBe(848)
    })

    it('stays put with no program scene', () => {
      show(on(10, { programScene: null }))
      expect(list().scrollTop).toBe(0)
    })

    it('moves only the scene list, and leaves focus where it was', () => {
      const into = vi.spyOn(Element.prototype, 'scrollIntoView')
      const { rerender, region } = show(on(1))
      const body = within(region).getByRole('group', { name: 'OBS' })
      const mic = screen.getByRole('button', { name: /^Mic/ })
      mic.focus()
      rerender(<ObsPanel obs={on(10)} />)
      expect(list().scrollTop).toBe(848)
      expect(mic).toHaveFocus()
      // scrollIntoView would drag the panel body and the page along.
      expect(into).not.toHaveBeenCalled()
      for (const el of [body, region, document.documentElement]) expect(el.scrollTop).toBe(0)
    })
  })

  it('says so when OBS lists no scenes', () => {
    show(live({ scenes: [], programScene: null }))
    const group = screen.getByRole('group', { name: 'Scenes' })
    expect(within(group).getByText('OBS has no scenes yet')).toBeInTheDocument()
    expect(within(group).queryAllByRole('button')).toEqual([])
    // Nothing to scroll, so no scroller and no height held for a row of scenes.
    expect(group).not.toHaveClass('overflow-y-auto')
    expect(group.parentElement).toHaveClass('shrink-0')
    expect(group.parentElement).not.toHaveClass('min-h-33')
  })

  it('says so when OBS has neither a mic nor desktop audio', () => {
    show(live({ mic: null, desktop: null }))
    const group = screen.getByRole('group', { name: 'Audio' })
    expect(within(group).getByText('OBS has no mic or desktop audio')).toBeInTheDocument()
    expect(within(group).queryAllByRole('button')).toEqual([])
  })

  it.each<[string, Partial<ObsState>]>([
    ['a scene and both sources', {}],
    ['only a mic', { desktop: null }],
    ['only desktop audio', { mic: null }],
  ])('has no empty text with %s', (_, extra) => {
    const { region } = show(live(extra))
    expect(within(region).queryByText(/^OBS has no/)).toBeNull()
  })

  it("leaves room inside the scrolling body for its buttons' 4px focus rings", () => {
    const { region } = show(live())
    // Any wrapper between the scroller and the buttons may carry it; happy-dom has no layout.
    const body = within(region).getByRole('group', { name: 'OBS' })
    expect(body.firstElementChild).toHaveClass('p-1')
  })

  describe('audio', () => {
    it('shows a live mic and desktop as pressed toggles, without a warning', () => {
      const { region } = show(live())
      const mic = screen.getByRole('button', { name: /^Mic/ })
      const desktop = screen.getByRole('button', { name: /^Desktop/ })
      expect(mic).toHaveAttribute('aria-pressed', 'true')
      expect(desktop).toHaveAttribute('aria-pressed', 'true')
      expect(mic.className).toMatch(TOUCH)
      expect(desktop.className).toMatch(TOUCH)
      expect(within(region).queryByText('Muted')).toBeNull()
    })

    // A live toggle is a tint and Start stream is the solid Emerald, so a source just muted must
    // not turn solid under the pointer the tap left on it.
    it.each([
      ['live', false],
      ['muted', true],
    ])('never takes the solid Emerald, hovered or not, while %s', (_, muted) => {
      show(live({ desktop: { name: 'Desktop Placeholder', muted } }))
      const desktop = screen.getByRole('button', { name: /^Desktop/ })
      expect(desktop.className).not.toMatch(/(^|\s)(\S+:)?bg-(accent|primary)(\/\d+)?(\s|$)/)
      expect(desktop).toHaveClass('hover:bg-surface-raised', 'hover:text-foreground')
    })

    it('reads a muted source as a warning: Muted text in the warning tone', () => {
      show(live({ mic: { name: 'Mic Placeholder', muted: true } }))
      const mic = screen.getByRole('button', { name: /^Mic/ })
      expect(mic).toHaveAttribute('aria-pressed', 'false')
      expect(mic).toHaveAccessibleName('Mic Muted')
      const muted = within(mic).getByText('Muted')
      for (const t of tokens('warning')) expect(muted.className).toContain(t)
      expect(screen.getByRole('button', { name: /^Desktop/ })).not.toHaveTextContent('Muted')
    })

    describe('with the mic muted', () => {
      const mutedMic = { name: 'Mic Placeholder', muted: true }
      const FILL = ['border-warning', 'bg-warning', 'text-warning-foreground']

      it('fills the Mic tile with the warning tone while live, still saying Muted', () => {
        show(live({ streaming: true, mic: mutedMic }))
        const mic = screen.getByRole('button', { name: 'Mic Muted' })
        expect(mic).toHaveClass(...FILL)
        // A tap leaves the pointer on the tile, so hover keeps the fill.
        expect(mic).toHaveClass('hover:bg-warning', 'hover:text-warning-foreground')
        expect(mic.className).toMatch(TOUCH)
        expect(within(mic).getByText('Muted')).toBeInTheDocument()
      })

      // Forced colours repaint the warning fill, which would leave only the text to tell the
      // alarm from a plain muted tile.
      it('fills the Mic tile with Highlight in forced colours while live', () => {
        show(live({ streaming: true, mic: mutedMic }))
        expect(screen.getByRole('button', { name: 'Mic Muted' })).toHaveClass(...FORCED_FILL)
      })

      it('leaves a plain muted tile unfilled in forced colours', () => {
        show(live({ mic: mutedMic, desktop: { name: 'Desktop Placeholder', muted: true } }))
        for (const name of ['Mic Muted', 'Desktop Muted']) {
          const tile = screen.getByRole('button', { name })
          for (const c of FORCED_FILL) expect(tile).not.toHaveClass(c)
        }
      })

      it('leaves the tile unfilled while not live, or once unmuted', () => {
        const { rerender } = show(live({ mic: mutedMic }))
        const mic = screen.getByRole('button', { name: /^Mic/ })
        for (const c of FILL) expect(mic).not.toHaveClass(c)
        rerender(<ObsPanel obs={live({ streaming: true })} />)
        for (const c of FILL) expect(mic).not.toHaveClass(c)
      })

      it('never fills the Desktop tile: only the mic says whether they can hear you', () => {
        show(live({ streaming: true, desktop: { name: 'Desktop Placeholder', muted: true } }))
        const desktop = screen.getByRole('button', { name: 'Desktop Muted' })
        for (const c of FILL) expect(desktop).not.toHaveClass(c)
      })
    })

    it('mutes a live source and unmutes a muted one by its OBS name', () => {
      show(live({ desktop: { name: 'Desktop Placeholder', muted: true } }))
      fireEvent.click(screen.getByRole('button', { name: /^Mic/ }))
      fireEvent.click(screen.getByRole('button', { name: /^Desktop/ }))
      expect(vi.mocked(api.obsSetMute).mock.calls).toEqual([
        ['Mic Placeholder', true],
        ['Desktop Placeholder', false],
      ])
    })

    it('leaves out a source OBS does not have', () => {
      show(live({ mic: null }))
      expect(screen.queryByRole('button', { name: /^Mic/ })).toBeNull()
      expect(screen.getByRole('button', { name: /^Desktop/ })).toBeInTheDocument()
    })
  })

  describe('stream and recording', () => {
    it('starts the recording with one tap', () => {
      show(live())
      fireEvent.click(screen.getByRole('button', { name: 'Start recording' }))
      expect(api.obsRecord).toHaveBeenCalledWith(true)
    })

    describe.each([
      ['Start stream', 'Tap again to go live', {}, 'obsStream', true],
      ['Stop recording', 'Tap again to stop', { recording: true }, 'obsRecord', false],
    ] as const)('%s', (label, again, extra, command, sent) => {
      it('acts only on a second tap, touch-sized both times', () => {
        show(live(extra))
        const button = screen.getByRole('button', { name: label })
        expect(button.className).toMatch(TOUCH)
        fireEvent.click(button)
        expect(api[command]).not.toHaveBeenCalled()
        const confirm = screen.getByRole('button', { name: again })
        expect(confirm.className).toMatch(TOUCH)
        settle()
        fireEvent.click(confirm)
        expect(vi.mocked(api[command]).mock.calls).toEqual([[sent]])
      })

      it('disarms once the confirm window has passed', () => {
        show(live(extra))
        fireEvent.click(screen.getByRole('button', { name: label }))
        act(() => vi.advanceTimersByTime(CONFIRM_MS - 1))
        expect(screen.getByRole('button', { name: again })).toBeInTheDocument()
        act(() => vi.advanceTimersByTime(1))
        fireEvent.click(screen.getByRole('button', { name: label }))
        expect(api[command]).not.toHaveBeenCalled()
      })
    })

    // Forced colours replace the fill, which is all that draws a solid button.
    it.each([
      ['Start stream', false, 'Tap again to go live'],
      ['End stream', true, 'Tap again to end'],
    ])('keeps an edge on %s in forced colours, armed or not', (label, streaming, again) => {
      show(live({ streaming }))
      const button = screen.getByRole('button', { name: label })
      expect(button).toHaveClass('forced-colors:border')
      fireEvent.click(button)
      expect(screen.getByRole('button', { name: again })).toHaveClass('forced-colors:border')
    })

    it('never carries an armed Start stream over to End stream', () => {
      const { rerender } = show(live())
      fireEvent.click(screen.getByRole('button', { name: 'Start stream' }))
      rerender(<ObsPanel obs={live({ streaming: true })} />)
      expect(screen.getByRole('button', { name: 'End stream' })).toBeInTheDocument()
    })

    it.each<[string, Partial<ObsState>]>([
      ['Starting stream…', { streamPending: 'starting' }],
      ['Ending stream…', { streaming: true, streamPending: 'stopping' }],
      ['Starting recording…', { recordPending: 'starting' }],
      ['Stopping recording…', { recording: true, recordPending: 'stopping' }],
    ])('reads "%s" and takes no tap until OBS confirms', (label, extra) => {
      show(live(extra))
      const group = screen.getByRole('group', { name: 'Output' })
      expect(within(group).getAllByRole('button')).toHaveLength(2)
      const button = within(group).getByRole('button', { name: label })
      expect(button).toBeDisabled()
      expect(button.className).toMatch(TOUCH)
    })

    it('ends the stream only on a second tap', () => {
      show(live({ streaming: true }))
      fireEvent.click(screen.getByRole('button', { name: 'End stream' }))
      expect(api.obsStream).not.toHaveBeenCalled()
      const confirm = screen.getByRole('button', { name: 'Tap again to end' })
      expect(confirm.className).toMatch(TOUCH)
      settle()
      fireEvent.click(confirm)
      expect(api.obsStream).toHaveBeenCalledWith(false)
      expect(api.obsStream).toHaveBeenCalledTimes(1)
    })

    it('disarms End stream as soon as the confirming tap ends the stream', () => {
      show(live({ streaming: true }))
      fireEvent.click(screen.getByRole('button', { name: 'End stream' }))
      settle()
      fireEvent.click(screen.getByRole('button', { name: 'Tap again to end' }))
      expect(screen.getByRole('button', { name: 'End stream' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'End stream' }))
      expect(api.obsStream).toHaveBeenCalledTimes(1)
    })

    it('leaves End stream disarmed when OBS refuses to end it', async () => {
      vi.mocked(api.obsStream).mockRejectedValueOnce('synthetic refusal')
      show(live({ streaming: true }))
      fireEvent.click(screen.getByRole('button', { name: 'End stream' }))
      settle()
      await act(async () =>
        fireEvent.click(screen.getByRole('button', { name: 'Tap again to end' })),
      )
      expect(screen.getByRole('alert')).toHaveTextContent('synthetic refusal')
      expect(screen.getByRole('button', { name: 'End stream' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Tap again to end' })).toBeNull()
    })

    it('reverts the armed End stream after the confirm window', () => {
      show(live({ streaming: true }))
      fireEvent.click(screen.getByRole('button', { name: 'End stream' }))
      act(() => vi.advanceTimersByTime(CONFIRM_MS - 1))
      expect(screen.getByRole('button', { name: 'Tap again to end' })).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(1))
      fireEvent.click(screen.getByRole('button', { name: 'End stream' }))
      expect(api.obsStream).not.toHaveBeenCalled()
    })

    it('gives a few seconds to confirm', () => {
      expect(CONFIRM_MS).toBeGreaterThanOrEqual(2000)
      expect(CONFIRM_MS).toBeLessThanOrEqual(6000)
    })

    it('forgets an armed End stream once the stream ends elsewhere', () => {
      const { rerender } = show(live({ streaming: true }))
      fireEvent.click(screen.getByRole('button', { name: 'End stream' }))
      rerender(<ObsPanel obs={live()} />)
      rerender(<ObsPanel obs={live({ streaming: true })} />)
      expect(screen.getByRole('button', { name: 'End stream' })).toBeInTheDocument()
    })

    it('marks the panel live and recording in its header', () => {
      const { region, rerender } = show(live())
      expect(within(region).queryByText('Live')).toBeNull()
      expect(within(region).queryByText('Recording')).toBeNull()
      rerender(<ObsPanel obs={live({ streaming: true, recording: true })} />)
      for (const label of ['Live', 'Recording'])
        expect(within(region).getByText(label)).toHaveClass('h-9', 'px-4', 'text-xl')
    })
  })

  describe('label badges', () => {
    it.each<[string, Partial<ObsState>, 'in a toggle'?]>([
      ['Live', { streaming: true }],
      ['Recording', { recording: true }],
      ['Reconnecting', { streaming: true, reconnecting: true }],
      ['Not sending', { streaming: true, health: health(true) }],
      ['Muted', { mic: { name: 'Mic Placeholder', muted: true } }, 'in a toggle'],
    ])('keeps the "%s" colour under the mouse', (text, state, toggle) => {
      const { region } = show(live(state))
      const badge = within(region).getByText(text)
      // "Muted" sits in its source's toggle, which tints its own surface on hover.
      expectColourHeld(badge, toggle && (badge.closest('button') as HTMLElement))
    })
  })

  describe('a failing stream', () => {
    const header = (region: HTMLElement) =>
      within(region).getByRole('heading', { name: 'OBS' }).parentElement as HTMLElement

    it('replaces Live with a destructive "Not sending" once stalled', () => {
      const { region, rerender } = show(live({ streaming: true, health: health(false) }))
      expect(within(header(region)).getByText('Live')).toBeInTheDocument()
      expect(within(region).queryByText('Not sending')).toBeNull()
      rerender(<ObsPanel obs={live({ streaming: true, health: health(true) })} />)
      const badge = within(header(region)).getByText('Not sending')
      for (const t of tokens('destructive')) expect(badge.className).toContain(t)
      expect(badge).toHaveClass('h-9', 'px-4', 'text-xl')
      expect(within(region).queryByText('Live')).toBeNull()
    })

    it('replaces Live with a warning-toned "Reconnecting" while OBS reconnects', () => {
      const { region } = show(live({ streaming: true, reconnecting: true, health: health(false) }))
      const badge = within(header(region)).getByText('Reconnecting')
      for (const t of tokens('warning')) expect(badge.className).toContain(t)
      expect(badge).toHaveClass('h-9', 'px-4', 'text-xl')
      expect(within(region).queryByText('Live')).toBeNull()
      expect(within(region).queryByText('Not sending')).toBeNull()
    })

    it('shows both when a reconnect drags on, and keeps every control', () => {
      const { region } = show(live({ streaming: true, reconnecting: true, health: health(true) }))
      expect(within(header(region)).getByText('Reconnecting')).toBeInTheDocument()
      expect(within(header(region)).getByText('Not sending')).toBeInTheDocument()
      for (const name of ['Scene Alpha', 'End stream', 'Start recording'])
        expect(within(region).getByRole('button', { name })).toBeInTheDocument()
    })
  })

  describe('a dropped stream', () => {
    const states: [string, ObsState][] = [
      ['connected', live({ streamDropped: true })],
      ['off', { ...idle('off'), streamDropped: true }],
      ['no-settings', { ...idle('no-settings'), streamDropped: true }],
      ['connecting', { ...idle('connecting'), streamDropped: true }],
      ['auth-failed', { ...idle('auth-failed'), streamDropped: true }],
    ]

    it.each(states)('is announced and dismissed by touch while %s', (_, state) => {
      const { region, rerender } = show(state)
      expect(within(region).getByRole('alert')).toHaveTextContent(
        /^Stream dropped\s*It ended and no stop was seen\.$/,
      )
      const dismiss = within(region).getByRole('button', { name: 'Dismiss' })
      expect(dismiss.className).toMatch(TOUCH)
      fireEvent.click(dismiss)
      expect(api.obsDismissDrop).toHaveBeenCalledTimes(1)
      // It stays up until the backend has cleared it.
      expect(within(region).getByRole('alert')).toBeInTheDocument()
      rerender(<ObsPanel obs={{ ...state, streamDropped: false }} />)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
    })

    it.each(states)('stays outside the scroller while %s', (_, state) => {
      const { region } = show(state)
      const scroller = within(region).getByRole('group', { name: 'OBS' })
      expect(scroller).not.toContainElement(within(region).getByRole('alert'))
    })

    it('leaves Start stream and a refusal in view', () => {
      const { region } = show(live({ streamDropped: true, refusal: 'Synthetic refusal' }))
      expect(within(region).getByRole('button', { name: 'Start stream' })).toBeEnabled()
      expect(within(region).getAllByRole('alert')).toHaveLength(2)
      // Beside Dismiss, not under it: a line more would push the outputs out of view.
      const row = within(region).getByRole('button', { name: 'Dismiss' }).parentElement
      expect(row).toContainElement(within(region).getByText('Synthetic refusal'))
    })

    it('says why a dismissal failed', async () => {
      vi.mocked(api.obsDismissDrop).mockRejectedValue('synthetic failure')
      const { region } = show(live({ streamDropped: true }))
      fireEvent.click(within(region).getByRole('button', { name: 'Dismiss' }))
      await act(async () => {})
      expect(within(region).getByText('synthetic failure')).toHaveAttribute('role', 'alert')
    })
  })

  it("shows OBS's own refusal as an alert outside the scroller until the state drops it", () => {
    const { region, rerender } = show(live({ refusal: "Couldn't start the stream: synthetic" }))
    const alert = within(region).getByRole('alert')
    expect(alert).toHaveTextContent("Couldn't start the stream: synthetic")
    expect(within(region).getByRole('group', { name: 'OBS' })).not.toContainElement(alert)
    rerender(<ObsPanel obs={live()} />)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it("shows a refused command's message as an alert and clears it on the next tap", async () => {
    vi.mocked(api.obsSetScene).mockRejectedValueOnce('OBS is not connected')
    show(live())
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Scene Alpha' })))
    expect(screen.getByRole('alert')).toHaveTextContent('OBS is not connected')
    expect(screen.getByRole('alert')).toHaveClass('text-destructive-text')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Scene Gamma' })))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the alert outside the scrolling controls, so it never lands below the fold', async () => {
    vi.mocked(api.obsSetScene).mockRejectedValueOnce('synthetic refusal')
    const { region } = show(live())
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Scene Alpha' })))
    const alert = within(region).getByRole('alert')
    expect(within(region).getByRole('group', { name: 'OBS' })).not.toContainElement(alert)
  })

  it("drops a refused command's alert once OBS disconnects, so a reconnect starts clean", async () => {
    vi.mocked(api.obsSetScene).mockRejectedValueOnce('synthetic refusal')
    const { rerender } = show(live())
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Scene Alpha' })))
    expect(screen.getByRole('alert')).toHaveTextContent('synthetic refusal')
    rerender(<ObsPanel obs={idle('connecting')} />)
    expect(screen.queryByRole('alert')).toBeNull()
    rerender(<ObsPanel obs={live()} />)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
