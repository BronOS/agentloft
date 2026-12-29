// The account's host, played here: settings, the secret store, the daemon's sign-in and Gmail.
import { Account, SCOPE } from '../backend/account.js'

export const ID = '4821-harbor.apps.googleusercontent.com'
export const SECRET = 'GOCSPX-SECRET'
export const settle = () => new Promise((go) => setTimeout(go, 5))
export const refusal = (reason, code = 'failed') => Object.assign(new Error('the daemon’s words'), { code, reason })

/** @param {{ kept?: object | null, marks?: Map<string, unknown>, clientId?: string, secret?: string | null }} [o] */
export function rig({ kept = null, marks = new Map(), clientId = ID, secret = SECRET } = {}) {
  const r = {
    values: { clientId },
    secret,
    kept: kept && JSON.stringify(kept),
    /** `ctx.storage`, which outlives a stop as the secret store does. */
    marks,
    locked: false,
    now: Date.parse('2026-12-28T12:00:00Z'),
    /** Sign-ins asked of the daemon: { provider, signal, yes(token), no(reason) }. */
    asked: [],
    refreshed: [],
    /** Grants asked to be forgotten, and those that were: a locked store refuses. */
    toForget: [],
    forgotten: [],
    called: [],
    /** What was kept and forgotten, in order. */
    did: [],
    waited: [],
    owners: 0,
    said: [],
    /** What a renewal and a call to Gmail answer. */
    refresh: async () => r.token('AT-2'),
    gmail: async () => ({ emailAddress: 'sam@harbor.example' }),
    token: (accessToken, more = {}) => ({
      grant: 'G-1',
      accessToken,
      expiresAt: new Date(r.now + 3_600_000).toISOString(),
      grantedScopes: [SCOPE],
      ...more,
    }),
  }
  const store = (work) => async (...args) => {
    if (r.locked) throw refusal('locked')
    return work(...args)
  }
  r.account = new Account({
    settings: {
      get: async () => r.values,
      secret: async () => {
        if (r.locked || r.noSettings) throw refusal('locked')
        return r.secret
      },
    },
    secrets: {
      get: store(() => r.kept),
      set: store(async (_, v) => {
        r.did.push(`keep ${JSON.parse(v).grant ?? 'none'}`)
        r.kept = v
        // Written, and the answer is on its way.
        await r.holdKeep
      }),
      delete: store(() => (r.did.push('delete'), void (r.kept = null))),
    },
    storage: {
      get: async (k) => (r.marks.has(k) ? { value: r.marks.get(k), revision: 1 } : null),
      set: async (k, v) => void r.marks.set(k, v),
      delete: async (k) => void r.marks.delete(k),
    },
    oauth: {
      authorize: (provider, { signal }) =>
        new Promise((yes, no) => {
          signal.addEventListener('abort', () => no(Object.assign(new Error('aborted'), { code: 'cancelled' })))
          r.asked.push({ provider, signal, yes, no: (reason, code) => no(refusal(reason, code)) })
        }),
      refresh: (grant, { signal }) => ((r.refreshSignal = signal), r.refreshed.push(grant), r.refresh(grant)),
      forget: (grant) => (r.toForget.push(grant), store(() => (r.did.push(`forget ${grant}`), void r.forgotten.push(grant)))()),
    },
    held: (ms) => r.held?.(ms),
    changed: () => (r.said.push(r.account.status()), r.changed?.()),
    call: (name, args, o) => (r.called.push({ name, args, token: o.token }), r.gmail(o.token, name, o.signal, args, o)),
    now: () => r.now,
    mark: () => `O-${++r.owners}`,
    wait: async (ms) => void r.waited.push(ms),
  })
  r.status = () => r.account.status()
  r.begin = async () => {
    r.account.settings(r.values)
    await r.account.start()
    await r.account.check()
  }
  /** The same computer after a stop: what is kept, and nothing else. */
  r.again = () => rig({ kept: JSON.parse(r.kept), marks: r.marks, clientId: r.values.clientId, secret: r.secret })
  r.signIn = async (more) => {
    await r.account.signIn()
    r.asked.at(-1).yes(r.token('AT-1', more))
    await settle()
  }
  return r
}
export const why = (r) => r.status().problem?.why ?? null
