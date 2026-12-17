// The pages that redeem a link, and the pages a browser sees with no access: sign in, access ended, and the version
// notice.

import { useEffect, useState, type ReactNode } from 'react'
import { copyText, Icon, Notice } from '../ui/kit.tsx'
import { redeem, takeSecret, type RedeemKind, type Redeemed } from './redeem.ts'
import { saveCredential, type KeyStore } from './store.ts'

type Here = Pick<Location, 'hash' | 'pathname'>

/** Redeems the link this page was opened with. The fragment is stripped before anything is sent. On success the
 * credential is kept for its role and the address becomes the role's home. */
export async function redeemLink(
  kind: RedeemKind,
  deps: { here: Here; history: Pick<History, 'replaceState'>; keys: KeyStore; fetchFn?: typeof fetch },
): Promise<Redeemed> {
  const secret = takeSecret(deps.here, deps.history)
  const result = await redeem(kind, secret, deps.fetchFn)
  if (result.ok) {
    saveCredential(kind === 'pair' ? 'owner' : 'guest', result.credential, deps.keys)
    deps.history.replaceState(null, '', kind === 'pair' ? '/' : '/guest')
  }
  return result
}

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="cmd">
      <span>$ {text}</span>
      <button
        type="button"
        className="al-small"
        onClick={() => void copyText(text).then((ok) => setCopied(ok))}
        aria-label={`Copy “${text}”`}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

export function Page({ children }: { children: ReactNode }) {
  // Nothing of a project or a tab is shown here, so the browser tab says nothing of them either (a guest whose access
  // ended kept the last tab's title).
  useEffect(() => {
    document.title = 'agentloft'
  }, [])
  return (
    <main className="al-page">
      <div className="signin">{children}</div>
    </main>
  )
}

export function Redeeming() {
  return (
    <Page>
      <h1>Signing in…</h1>
    </Page>
  )
}

type Refused = Exclude<Redeemed, { ok: true }>['reason']

const FAILED: Record<RedeemKind, Record<Refused, [string, string]>> = {
  pair: {
    spent: [
      'This sign-in link has expired or was already used',
      'Each link signs in one browser, once, within 2 minutes, so a copied link is no use to anyone else. Run aloft open again for a new one.',
    ],
    missing: ['This sign-in link is incomplete', 'Open the whole link that aloft open printed, or run it again.'],
    limited: ['Too many tries', 'Wait a minute, then run aloft open again.'],
    refused: ['This sign-in link does not work', 'Run aloft open again for a new one.'],
    unreachable: ['agentloft is not answering', 'Check that it is running on this computer, then run aloft open again.'],
  },
  invite: {
    spent: ['This invite has expired or was already used', 'An invite lets one browser in, once. Ask the person who shared it for a new link.'],
    missing: ['This invite link is incomplete', 'Open the whole link you were sent.'],
    limited: ['Too many tries', 'Wait a minute, then open the link again.'],
    refused: ['This invite does not work', 'Ask the person who shared it for a new link.'],
    unreachable: ['agentloft is not answering', 'The computer that shared this link may be off. Try again later.'],
  },
}

export function LinkFailed({ kind, reason }: { kind: RedeemKind; reason: Refused }) {
  const [title, text] = FAILED[kind][reason]
  return (
    <Page>
      <Notice tone="error" title={title}>
        {text}
      </Notice>
      {kind === 'pair' ? <Command text="aloft open" /> : null}
    </Page>
  )
}

/** The owner with no credential (or a refused one). */
export function SignIn() {
  return (
    <Page>
      <h1>Sign in to agentloft</h1>
      <p>Run this in a terminal on this computer. It opens this page signed in. The link works once, for 2 minutes.</p>
      <Command text="aloft open" />
    </Page>
  )
}

/** A guest whose access ended, or who never had any in this browser. */
export function AccessEnded() {
  return (
    <Page>
      <Icon name="lock" />
      <h1>Your access has ended</h1>
      <p>The person who shared this with you removed it, or the link was never opened in this browser. Ask them for a new link.</p>
    </Page>
  )
}

export function VersionMismatch() {
  return (
    <Page>
      <Notice
        tone="warn"
        title="This page does not match agentloft"
        actions={[{ label: 'Reload', primary: true, onClick: () => location.reload() }]}
      >
        agentloft was updated while this page was open, and reloading did not bring the new page. Reload once more, or
        close this tab and run aloft open.
      </Notice>
    </Page>
  )
}
