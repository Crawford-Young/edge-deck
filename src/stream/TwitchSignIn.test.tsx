import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api'
import { TwitchSignIn, type SignedOutAuth } from './TwitchSignIn'

vi.mock('../api', () => ({ twitchSignIn: vi.fn() }))

const TOUCH = /\b(min-)?h-24\b/

const show = (auth: SignedOutAuth) => render(<TwitchSignIn auth={auth} />)

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(api.twitchSignIn).mockResolvedValue(undefined)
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
    expect(screen.getByText('https://example.test/activate')).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it("shows an error's message with a retry", () => {
    show({ status: 'error', message: 'synthetic network down' })
    expect(screen.getByText('synthetic network down')).toBeInTheDocument()
    const retry = screen.getByRole('button', { name: 'Try again' })
    expect(retry.className).toMatch(TOUCH)
    fireEvent.click(retry)
    expect(api.twitchSignIn).toHaveBeenCalledTimes(1)
  })
})
