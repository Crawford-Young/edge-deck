import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api'
import { TwitchSignIn, type SignedOutAuth } from './TwitchSignIn'

vi.mock('../api', () => ({ twitchSignIn: vi.fn(), twitchSignOut: vi.fn() }))

const TOUCH = /\b(min-)?h-24\b/

const show = (auth: SignedOutAuth) => render(<TwitchSignIn auth={auth} />)

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(api.twitchSignIn).mockResolvedValue(undefined)
  vi.mocked(api.twitchSignOut).mockResolvedValue(undefined)
})

describe('TwitchSignIn', () => {
  it('says it is checking saved sign-in, with nothing to tap', () => {
    show({ status: 'checking' })
    expect(screen.getByText('Checking Twitch sign-in…')).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('explains that Twitch is not set up until the owner registers the app', () => {
    show({ status: 'not-configured' })
    expect(screen.getByText("Twitch isn't set up yet")).toBeInTheDocument()
    expect(screen.getByText(/register/i)).toHaveTextContent(/Twitch developer console/)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('offers a touch-sized sign-in when signed out', () => {
    show({ status: 'signed-out' })
    const button = screen.getByRole('button', { name: 'Sign in to Twitch' })
    expect(button.className).toMatch(TOUCH)
    fireEvent.click(button)
    expect(api.twitchSignIn).toHaveBeenCalledTimes(1)
  })

  it('shows the code large and where to enter it while pending', () => {
    show({
      status: 'pending',
      userCode: 'WXYZ-1234',
      verificationUri: 'https://example.test/activate',
      expiresAtMs: 1_800_000,
    })
    const code = screen.getByText('WXYZ-1234')
    expect(code.className).toMatch(/\btext-(5xl|6xl|7xl|8xl|9xl)\b/)
    // A long address wraps inside the panel instead of running out of it.
    expect(screen.getByText('https://example.test/activate')).toHaveClass('break-all')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it("shows a failed sign-in's message with a new sign-in", () => {
    show({ status: 'error', message: 'synthetic network down' })
    expect(screen.getByText('Twitch sign-in failed')).toBeInTheDocument()
    expect(screen.getByText('synthetic network down')).toBeInTheDocument()
    const retry = screen.getByRole('button', { name: 'Try again' })
    expect(retry.className).toMatch(TOUCH)
    fireEvent.click(retry)
    expect(api.twitchSignIn).toHaveBeenCalledTimes(1)
  })

  it('says a dropped session reconnects on its own, keeps the sign-in, and offers no new code', () => {
    show({ status: 'unavailable', message: 'synthetic session dropped' })
    expect(screen.getByText('Twitch is unavailable')).toBeInTheDocument()
    expect(screen.getByText('synthetic session dropped')).toBeInTheDocument()
    expect(screen.getByText(/sign-in is kept/i)).toHaveTextContent(/on its own/)
    expect(screen.queryByText(/sign-in failed/i)).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('says a refused sign-out did not finish, keeps the sign-in unused, and retries the sign-out', () => {
    show({ status: 'sign-out-failed', message: 'synthetic store locked' })
    expect(screen.getByText("Couldn't forget the Twitch sign-in")).toBeInTheDocument()
    expect(screen.getByText('synthetic store locked')).toBeInTheDocument()
    expect(screen.getByText(/won't be used again/i)).toHaveTextContent(/until you sign in/)
    const retry = screen.getByRole('button', { name: 'Try again' })
    expect(retry.className).toMatch(TOUCH)
    fireEvent.click(retry)
    expect(api.twitchSignOut).toHaveBeenCalledTimes(1)
    expect(api.twitchSignIn).not.toHaveBeenCalled()
  })

  const failures: [string, SignedOutAuth, string, 'twitchSignIn' | 'twitchSignOut', string][] = [
    [
      'sign-in',
      { status: 'signed-out' },
      'Sign in to Twitch',
      'twitchSignIn',
      "Couldn't start the sign-in",
    ],
    [
      'retried sign-in',
      { status: 'error', message: 'synthetic network down' },
      'Try again',
      'twitchSignIn',
      "Couldn't start the sign-in",
    ],
    [
      'retried sign-out',
      { status: 'sign-out-failed', message: 'synthetic store locked' },
      'Try again',
      'twitchSignOut',
      "Couldn't sign out",
    ],
  ]

  it.each(failures)(
    'shows a rejected %s as an alert, and clears it on the next tap',
    async (_, auth, button, command, text) => {
      vi.mocked(api[command]).mockRejectedValueOnce('synthetic refusal')
      show(auth)
      const tap = () =>
        act(async () => {
          fireEvent.click(screen.getByRole('button', { name: button }))
        })
      await tap()
      expect(screen.getByRole('alert')).toHaveTextContent(`${text}: synthetic refusal`)
      expect(screen.getByRole('alert')).toHaveClass('text-destructive-text')
      await tap()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(api[command]).toHaveBeenCalledTimes(2)
    },
  )

  it("drops a rejected sign-in's alert once the sign-in state moves on", async () => {
    vi.mocked(api.twitchSignIn).mockRejectedValueOnce('synthetic refusal')
    const { rerender } = show({ status: 'signed-out' })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign in to Twitch' }))
    })
    expect(screen.getByRole('alert')).toBeInTheDocument()
    rerender(<TwitchSignIn auth={{ status: 'error', message: 'synthetic network down' }} />)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each<SignedOutAuth>([
    { status: 'signed-out' },
    { status: 'error', message: 'synthetic network down' },
    { status: 'sign-out-failed', message: 'synthetic store locked' },
  ])("leaves room inside the scrolling body for its button's 4px focus ring: $status", (auth) => {
    const { container } = show(auth)
    expect(container.firstElementChild).toHaveClass('p-1')
  })
})
