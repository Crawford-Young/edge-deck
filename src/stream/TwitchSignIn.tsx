import { Button } from '@crawfordyoung/ui'
import { twitchSignIn, twitchSignOut, type TwitchAuth } from '../api'
import { Notice } from './Notice'

/** Every sign-in state but signed-in: what the Chat and Events panels show instead of their lists. */
export type SignedOutAuth = Exclude<TwitchAuth, { status: 'signed-in' }>

function SignInButton({ label }: { label: string }) {
  return (
    <Button size="touch" className="self-start text-xl" onClick={() => void twitchSignIn()}>
      {label}
    </Button>
  )
}

/** Twitch sign-in, one state at a time; the device code shows here while pending. */
export function TwitchSignIn({ auth }: { auth: SignedOutAuth }) {
  switch (auth.status) {
    case 'checking':
      return <Notice title="Checking Twitch sign-in…" />
    case 'not-configured':
      return (
        <Notice title="Twitch isn't set up yet">
          The owner needs to register edge-deck in the Twitch developer console and build its client
          ID into the app.
        </Notice>
      )
    case 'signed-out':
      return (
        <div className="flex flex-col gap-4">
          <Notice title="Signed out of Twitch">Sign in once to see chat and events here.</Notice>
          <SignInButton label="Sign in to Twitch" />
        </div>
      )
    case 'pending':
      return (
        <div className="flex flex-col gap-3">
          <p className="text-xl text-muted-foreground">Enter this code at</p>
          <p className="font-mono text-2xl">{auth.verificationUri}</p>
          <p className="font-mono text-6xl font-semibold tracking-widest">{auth.userCode}</p>
          <p className="text-xl text-muted-foreground">
            Approve it on your phone or main monitor; this updates on its own.
          </p>
        </div>
      )
    case 'error':
      return (
        <div className="flex flex-col gap-4">
          <Notice title="Twitch sign-in failed">{auth.message}</Notice>
          <SignInButton label="Try again" />
        </div>
      )
    case 'unavailable':
      return (
        <div className="flex flex-col gap-4">
          <Notice title="Twitch is unavailable">{auth.message}</Notice>
          <p className="text-xl text-muted-foreground">
            Your sign-in is kept; it reconnects on its own.
          </p>
        </div>
      )
    case 'sign-out-failed':
      return (
        <div className="flex flex-col gap-4">
          <Notice title="Couldn't forget the Twitch sign-in">{auth.message}</Notice>
          <p className="text-xl text-muted-foreground">It won't be used again until you sign in.</p>
          <Button size="touch" className="self-start text-xl" onClick={() => void twitchSignOut()}>
            Try again
          </Button>
        </div>
      )
  }
}
