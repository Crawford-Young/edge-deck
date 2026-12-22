import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONFIRM_MS, ConfirmButton } from './ConfirmButton'

const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms))
const tap = () => fireEvent.click(screen.getByRole('button'))

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('ConfirmButton', () => {
  const show = () => {
    const onConfirm = vi.fn()
    render(<ConfirmButton label="Go" again="Sure?" className="" onConfirm={onConfirm} />)
    return onConfirm
  }

  it('ignores every tap within 400 ms of arming, then takes the next one', () => {
    const onConfirm = show()
    tap()
    tap()
    pass(200)
    tap()
    pass(199)
    tap()
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Sure?' })).toBeInTheDocument()
    pass(1)
    tap()
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Go' })).toBeInTheDocument()
  })

  it('still disarms on time after an ignored tap', () => {
    const onConfirm = show()
    tap()
    pass(300)
    tap()
    pass(CONFIRM_MS - 301)
    expect(screen.getByRole('button', { name: 'Sure?' })).toBeInTheDocument()
    pass(1)
    expect(screen.getByRole('button', { name: 'Go' })).toBeInTheDocument()
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('ignores a bounce after each arming, not only the first', () => {
    const onConfirm = show()
    tap()
    pass(CONFIRM_MS)
    tap()
    pass(100)
    tap()
    expect(onConfirm).not.toHaveBeenCalled()
  })
})
