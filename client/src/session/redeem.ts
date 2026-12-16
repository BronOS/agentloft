// Redeeming a link: `/open#<secret>` (pairing this browser as the owner) or `/join#<secret>` (an invite). The secret
// lives only in the fragment, which never reaches the server in a request line, a log or a Referer. It is read and
// stripped from the address bar before anything else runs, then posted once.

import type { RedeemKind, RedeemRequest, RedeemResponse } from '@agentloft/sdk/protocol.gen.ts'

export type { RedeemKind }

/** Why a link did not work. The daemon answers an unknown, used or expired secret the same way, on purpose (nothing
 * tells which secrets exist), so the page says one thing for all three: `spent`. */
export type Refusal = 'missing' | 'spent' | 'limited' | 'refused' | 'unreachable'

export type Redeemed = { ok: true; credential: string } | { ok: false; reason: Refusal }

type Here = Pick<Location, 'hash' | 'pathname'>
type Replace = Pick<History, 'replaceState'>

/** Reads the fragment and removes it from the address bar (and the history entry). Returns the secret, or null. */
export function takeSecret(here: Here, history: Replace): string | null {
  const secret = here.hash.startsWith('#') ? here.hash.slice(1) : ''
  // Stripped whether or not it looks right: nothing that was in the fragment stays in the address bar.
  if (here.hash !== '') history.replaceState(null, '', here.pathname)
  return /^[A-Za-z0-9_-]{16,256}$/.test(secret) ? secret : null
}

/** Posts the secret. `fetchFn` is the page's `fetch` (a test passes its own). */
export async function redeem(
  kind: RedeemKind,
  secret: string | null,
  fetchFn: typeof fetch = fetch,
): Promise<Redeemed> {
  if (secret === null) return { ok: false, reason: 'missing' }
  let response: Response
  try {
    response = await fetchFn('/auth/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, secret } satisfies RedeemRequest),
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    return { ok: false, reason: 'unreachable' }
  }
  if (response.ok) {
    const body = (await response.json().catch(() => null)) as Partial<RedeemResponse> | null
    if (typeof body?.credential === 'string' && body.credential !== '') return { ok: true, credential: body.credential }
    return { ok: false, reason: 'refused' }
  }
  // Refusals carry no body: the status is all there is.
  if (response.status === 404) return { ok: false, reason: 'spent' }
  if (response.status === 429) return { ok: false, reason: 'limited' }
  return { ok: false, reason: 'refused' }
}
