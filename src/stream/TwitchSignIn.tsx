import { Button } from '@crawfordyoung/ui'
import { twitchSignIn, twitchSignOut, type TwitchAuth } from '../api'
import { CommandAlert } from './CommandAlert'
import { Notice } from './Notice'
import { useCommand } from './useCommand'

/** Leads the message of a sign-out command that was rejected. */
export const SIGN_OUT_FAILED = "Couldn't sign out"

/** Every sign-in state but signed-in: what the Chat and Events panels show instead of their lists. */
export type SignedOutAuth = Exclude<TwitchAuth, { status: 'signed-in' }>

/** A Twitch command's button; a rejected command says so under it until the next tap. */
function CommandButton({
  label,
  command,
  failure,
}: {
  label: string
  command: () => Promise<void>
  failure: string
}) {
  const { error, run } = useCommand()
  return (
    <>
      <Button size="touch" className="self-start text-xl" onClick={() => run(command())}>
        {label}
      </Button>
      {error !== null && <CommandAlert>{`${failure}: ${error}`}</CommandAlert>}
    </>
  )
}

function SignInButton({ label }: { label: string }) {
  return <CommandButton label={label} command={twitchSignIn} failure="Couldn't start the sign-in" />
}

function SignInState({ auth }: { auth: SignedOutAuth }) {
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
          <p className="font-mono text-2xl break-all">{auth.verificationUri}</p>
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
          <CommandButton label="Try again" command={twitchSignOut} failure={SIGN_OUT_FAILED} />
        </div>
      )
  }
}

/**
 * Twitch sign-in, one state at a time; the device code shows here while pending. Keyed by
 * state, so a rejected command's alert goes once the state moves on; the padding keeps a
 * button's 4px focus ring inside the panel's scroller, which clips.
 */
export function TwitchSignIn({ auth }: { auth: SignedOutAuth }) {
  return (
    <div key={auth.status} className="p-1">
      <SignInState auth={auth} />
    </div>
  )
}
