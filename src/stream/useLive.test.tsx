import { act, renderHook } from '@testing-library/react'
import { StrictMode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ObsState, TwitchState } from '../api'
import * as api from '../api'
import { OBS_CONNECTING, TWITCH_CHECKING, useLive, useObs, useTwitch } from './useLive'

vi.mock('../api', () => ({
  obsState: vi.fn(),
  onObsState: vi.fn(),
  twitchState: vi.fn(),
  onTwitchState: vi.fn(),
}))

type Listen = (cb: (n: number) => void) => Promise<() => void>

let cb: ((n: number) => void) | undefined
let unlisten: ReturnType<typeof vi.fn>
let subscribe: ReturnType<typeof vi.fn<Listen>>
let read: ReturnType<typeof vi.fn<() => Promise<number>>>

async function mount(wrapper?: typeof StrictMode) {
  const r = renderHook(() => useLive(subscribe, read, 0), wrapper ? { wrapper } : undefined)
  await act(async () => {})
  return r
}

beforeEach(() => {
  vi.resetAllMocks()
  cb = undefined
  unlisten = vi.fn()
  subscribe = vi.fn<Listen>((fn) => {
    cb = fn
    return Promise.resolve(unlisten as never)
  })
  read = vi.fn<() => Promise<number>>(() => Promise.resolve(1))
})

describe('useLive', () => {
  it('holds the initial value until the first read lands', () => {
    read.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useLive(subscribe, read, 0))
    expect(result.current).toBe(0)
  })

  it('subscribes before it reads, then applies the read', async () => {
    const order: string[] = []
    subscribe.mockImplementation((fn) => {
      order.push('subscribe')
      cb = fn
      return Promise.resolve(unlisten as never)
    })
    read.mockImplementation(() => {
      order.push('read')
      return Promise.resolve(7)
    })
    const { result } = await mount()
    expect(order).toEqual(['subscribe', 'read'])
    expect(result.current).toBe(7)
  })

  it('applies each event', async () => {
    const { result } = await mount()
    act(() => cb?.(2))
    expect(result.current).toBe(2)
    act(() => cb?.(3))
    expect(result.current).toBe(3)
  })

  it('drops a read that lands after an event', async () => {
    let resolve: (n: number) => void = () => {}
    read.mockReturnValue(new Promise((r) => (resolve = r)))
    const { result } = await mount()
    act(() => cb?.(5))
    await act(async () => resolve(1))
    expect(result.current).toBe(5)
  })

  it('keeps the current value when the read fails', async () => {
    read.mockRejectedValue(new Error('no backend'))
    const { result } = await mount()
    expect(result.current).toBe(0)
    act(() => cb?.(4))
    expect(result.current).toBe(4)
  })

  it('still reads once when it cannot subscribe', async () => {
    subscribe.mockRejectedValue(new Error('no events'))
    read.mockResolvedValue(9)
    const { result } = await mount()
    expect(result.current).toBe(9)
  })

  it('keeps the initial value when it can neither subscribe nor read', async () => {
    subscribe.mockRejectedValue(new Error('no events'))
    read.mockRejectedValue(new Error('no backend'))
    const { result } = await mount()
    expect(result.current).toBe(0)
  })

  it('unsubscribes on unmount and ignores anything after it', async () => {
    const { result, unmount } = await mount()
    unmount()
    expect(unlisten).toHaveBeenCalledTimes(1)
    act(() => cb?.(6))
    expect(result.current).toBe(1)
  })

  it('unsubscribes at once when unmounted before the subscription resolves', async () => {
    let resolve: (fn: () => void) => void = () => {}
    subscribe.mockReturnValue(new Promise((r) => (resolve = r)))
    const { unmount } = renderHook(() => useLive(subscribe, read, 0))
    unmount()
    await act(async () => resolve(unlisten as never))
    expect(unlisten).toHaveBeenCalledTimes(1)
    expect(read).not.toHaveBeenCalled()
  })

  it('does not read after an unmount when the subscription fails late', async () => {
    let reject: (e: Error) => void = () => {}
    subscribe.mockReturnValue(new Promise((_, r) => (reject = r)))
    const { unmount } = renderHook(() => useLive(subscribe, read, 0))
    unmount()
    await act(async () => reject(new Error('no events')))
    expect(read).not.toHaveBeenCalled()
  })

  it('ends with one live subscription under StrictMode', async () => {
    await mount(StrictMode)
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(unlisten).toHaveBeenCalledTimes(1)
  })
})

describe('useObs and useTwitch', () => {
  it('start as connecting and checking', () => {
    vi.mocked(api.onObsState).mockReturnValue(new Promise(() => {}))
    vi.mocked(api.onTwitchState).mockReturnValue(new Promise(() => {}))
    expect(renderHook(() => useObs()).result.current).toEqual(OBS_CONNECTING)
    expect(renderHook(() => useTwitch()).result.current).toEqual(TWITCH_CHECKING)
    expect(OBS_CONNECTING.connection).toBe('connecting')
    expect(TWITCH_CHECKING.auth).toEqual({ status: 'checking' })
  })

  it('read the OBS and Twitch states from the backend', async () => {
    const obs: ObsState = { ...OBS_CONNECTING, connection: 'off' }
    const twitch: TwitchState = { ...TWITCH_CHECKING, auth: { status: 'signed-out' } }
    vi.mocked(api.onObsState).mockResolvedValue((() => {}) as never)
    vi.mocked(api.onTwitchState).mockResolvedValue((() => {}) as never)
    vi.mocked(api.obsState).mockResolvedValue(obs)
    vi.mocked(api.twitchState).mockResolvedValue(twitch)
    const o = renderHook(() => useObs())
    const t = renderHook(() => useTwitch())
    await act(async () => {})
    expect(o.result.current).toEqual(obs)
    expect(t.result.current).toEqual(twitch)
  })
})
