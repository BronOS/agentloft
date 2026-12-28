// The account against a host that is played here: what is kept, what the person is told, and what is never said.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Account, SCOPE } from '../backend/account.js'
import { GmailError } from '../backend/http.js'
import { PAGES, say, WHYS } from '../backend/words.js'

const ID = '4821-harbor.apps.googleusercontent.com'
const SECRET = 'GOCSPX-SECRET'
const limit = { timeout: 3000 }
const settle = () => new Promise((go) => setTimeout(go, 5))
const refusal = (reason, code = 'failed') => Object.assign(new Error('the daemon’s words'), { code, reason })

/** @param {{ kept?: object | null, clientId?: string, secret?: string | null }} [o] */
function rig({ kept = null, clientId = ID, secret = SECRET } = {}) {
  const r = {
    values: { clientId },
    secret,
    kept: kept && JSON.stringify(kept),
    locked: false,
    now: Date.parse('2026-12-28T12:00:00Z'),
    /** Sign-ins asked of the daemon: { provider, signal, yes(token), no(reason) }. */
    asked: [],
    refreshed: [],
    forgotten: [],
    called: [],
    waited: [],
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
    settings: { get: async () => r.values, secret: async () => r.secret },
    secrets: {
      get: store(() => r.kept),
      set: store((_, v) => void (r.kept = v)),
      delete: store(() => void (r.kept = null)),
    },
    oauth: {
      authorize: (provider, { signal }) =>
        new Promise((yes, no) => {
          signal.addEventListener('abort', () => no(Object.assign(new Error('aborted'), { code: 'cancelled' })))
          r.asked.push({ provider, signal, yes, no: (reason, code) => no(refusal(reason, code)) })
        }),
      refresh: (grant) => (r.refreshed.push(grant), r.refresh(grant)),
      forget: async (grant) => void r.forgotten.push(grant),
    },
    changed: () => r.said.push(r.account.status()),
    call: (name, args, o) => (r.called.push({ name, args, token: o.token }), r.gmail(o.token)),
    now: () => r.now,
    wait: async (ms) => void r.waited.push(ms),
  })
  r.status = () => r.account.status()
  r.begin = async () => {
    r.account.settings(r.values)
    await r.account.start()
    await r.account.check()
  }
  r.signIn = async (more) => {
    await r.account.signIn()
    r.asked.at(-1).yes(r.token('AT-1', more))
    await settle()
  }
  return r
}
const why = (r) => r.status().problem?.why ?? null

test('a sign-in: what Google is asked for, who it is, and what is kept', limit, async () => {
  const r = rig()
  await r.begin()
  assert.deepEqual(r.status(), { state: 'signedOut', email: null, hasClient: true, problem: null })
  assert.deepEqual(await r.account.signIn(), { started: true })
  assert.equal(r.status().state, 'waiting')
  assert.deepEqual(r.asked[0].provider, {
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientId: ID,
    clientSecret: SECRET,
    scopes: ['https://www.googleapis.com/auth/gmail.modify'],
    params: { access_type: 'offline', prompt: 'consent' },
  })
  r.asked[0].yes(r.token('AT-1'))
  await settle()
  assert.deepEqual(r.status(), { state: 'signedIn', email: 'sam@harbor.example', hasClient: true, problem: null })
  assert.deepEqual(r.called, [{ name: 'profile', args: {}, token: 'AT-1' }])
  assert.deepEqual(JSON.parse(r.kept), { clientId: ID, grant: 'G-1', email: 'sam@harbor.example' })
  assert.doesNotMatch(JSON.stringify([r.kept, r.said]), /AT-|SECRET/)
})

test('after a restart it is signed in, with a new token', limit, async () => {
  const r = rig({ kept: { clientId: ID, grant: 'G-1', email: 'sam@harbor.example' } })
  await r.account.start()
  assert.deepEqual([r.status().state, r.status().email], ['signedIn', 'sam@harbor.example'])
  await r.account.check()
  assert.deepEqual([r.refreshed, r.called.map((c) => c.token)], [['G-1'], ['AT-2']])
})

test('no sign-in without a client, or with something that is none', limit, async () => {
  for (const [o, want] of [
    [{ clientId: '' }, 'noClient'],
    [{ secret: null }, 'noClient'],
    [{ secret: '  ' }, 'noClient'],
    [{ clientId: 'GOCSPX-the-secret-by-mistake' }, 'badId'],
    [{ clientId: `${ID} ${ID}` }, 'badId'],
  ]) {
    const r = rig(o)
    await r.begin()
    assert.deepEqual(await r.account.signIn(), { started: false })
    assert.equal(why(r), want, JSON.stringify(o))
    assert.deepEqual([r.asked, r.status().state], [[], 'signedOut'])
    // Told no longer once it is another.
    r.values = { clientId: ID }
    r.secret = SECRET
    r.account.settings(r.values)
    await r.account.look()
    assert.deepEqual([why(r), r.status().hasClient], [null, true])
  }
  // Spaces that came along with the copy.
  const r = rig({ clientId: ` ${ID}\n`, secret: `${SECRET} ` })
  await r.begin()
  await r.account.signIn()
  assert.deepEqual([r.asked[0].provider.clientId, r.asked[0].provider.clientSecret], [ID, SECRET])
})

test('what Google or the daemon refuses is said, and nothing is kept', limit, async () => {
  const cases = { denied: 'denied', invalidClient: 'wrongClient', timeout: 'timeout', elsewhere: 'elsewhere', busy: 'busy', noClick: 'noClick', noClient: 'noClick', locked: 'locked', badResponse: 'failed', somethingNew: 'failed' }
  for (const [reason, want] of Object.entries(cases)) {
    const r = rig()
    await r.begin()
    await r.account.signIn()
    r.asked[0].no(reason)
    await settle()
    assert.deepEqual([r.status().state, why(r), r.kept], ['signedOut', want, null], reason)
  }
  // The daemon's limit on pages opened has a code and no reason.
  const r = rig()
  await r.begin()
  await r.account.signIn()
  r.asked[0].no(undefined, 'limited')
  await settle()
  assert.equal(why(r), 'limited')
})

test('a box left out at Google: the sign-in is given back, and an earlier one stays', limit, async () => {
  const r = rig()
  await r.begin()
  await r.signIn({ grantedScopes: ['openid'] })
  assert.deepEqual([r.status().state, why(r), r.forgotten, r.kept, r.called], ['signedOut', 'noAccess', ['G-1'], null, []])

  const again = rig({ kept: { clientId: ID, grant: 'G-0', email: 'sam@harbor.example' } })
  await again.begin()
  await again.signIn({ grantedScopes: [] })
  assert.deepEqual([again.status().state, why(again), again.forgotten], ['signedIn', 'noAccess', ['G-1']])
  assert.equal(JSON.parse(again.kept).grant, 'G-0')
})

test('a sign-in that ran out is forgotten, and why is kept over a restart', limit, async () => {
  for (const [reason, want] of [['invalidGrant', 'ended'], ['invalidClient', 'wrongClient'], ['notFound', 'lost']]) {
    const r = rig({ kept: { clientId: ID, grant: 'G-1', email: 'sam@harbor.example' } })
    r.refresh = async () => {
      throw refusal(reason)
    }
    await r.begin()
    assert.deepEqual([r.status().state, r.status().email, why(r), r.forgotten], ['signedOut', null, want, ['G-1']])
    assert.deepEqual(JSON.parse(r.kept), { clientId: ID, ended: want })
    const later = rig({ kept: JSON.parse(r.kept) })
    await later.begin()
    assert.deepEqual([why(later), later.refreshed], [want, []])
    await assert.rejects(later.account.call('profile', {}), { name: 'AccountError', why: want })
    await later.signIn()
    assert.deepEqual([later.status().state, why(later)], ['signedIn', null])
  }
})

test('Google out of reach, or a locked store, ends no sign-in', limit, async () => {
  const r = rig({ kept: { clientId: ID, grant: 'G-1', email: 'sam@harbor.example' } })
  for (const [reason, want] of [['badResponse', 'network'], ['timeout', 'network'], ['locked', 'locked']]) {
    r.refresh = async () => {
      throw refusal(reason)
    }
    await r.begin()
    assert.deepEqual([r.status().state, r.status().email, why(r)], ['signedIn', 'sam@harbor.example', want], reason)
  }
  r.refresh = async () => r.token('AT-2')
  await r.account.check()
  assert.deepEqual([r.status().state, why(r), r.forgotten], ['signedIn', null, []])

  const shut = rig({ kept: { clientId: ID, grant: 'G-1' } })
  shut.locked = true
  await shut.begin()
  assert.equal(why(shut), 'locked')
  shut.locked = false
  await shut.account.check()
  assert.deepEqual([shut.status().state, why(shut)], ['signedIn', null])
})

test('a sign-in that cannot be kept is none', limit, async () => {
  const r = rig()
  await r.begin()
  await r.account.signIn()
  r.locked = true
  r.asked[0].yes(r.token('AT-1'))
  await settle()
  assert.deepEqual([r.status().state, why(r), r.forgotten], ['signedOut', 'locked', ['G-1']])
})

test('a token is renewed a minute early, once for all, and when Gmail does not take it', limit, async () => {
  const r = rig()
  await r.begin()
  await r.signIn()
  r.now += 3_600_000 - 61_000
  await r.account.call('profile', {})
  assert.deepEqual(r.refreshed, [])
  r.now += 2_000
  r.refresh = async () => r.token('AT-2')
  await Promise.all([1, 2, 3].map(() => r.account.call('profile', {})))
  assert.deepEqual([r.refreshed, r.called.slice(-3).map((c) => c.token)], [['G-1'], ['AT-2', 'AT-2', 'AT-2']])

  // Taken away at Google before its time: one more try with a new one.
  r.gmail = async (token) => {
    if (token === 'AT-2') throw new GmailError('auth', 'no')
    return { emailAddress: 'sam@harbor.example' }
  }
  r.refresh = async () => r.token('AT-3')
  await r.account.call('profile', {})
  assert.deepEqual([r.called.at(-1).token, why(r)], ['AT-3', null])
  r.gmail = async () => {
    throw new GmailError('auth', 'no')
  }
  await assert.rejects(r.account.call('profile', {}), { kind: 'auth' })
  assert.deepEqual([r.status().state, why(r)], ['signedOut', 'ended'])
})

test('what Gmail refuses is said until it answers again; a missing mail is no problem of the account', limit, async () => {
  const r = rig()
  await r.begin()
  await r.signIn()
  for (const [kind, want] of [['apiOff', 'apiOff'], ['scope', 'noAccess'], ['refused', 'refused'], ['busy', 'wait'], ['bad', 'wait'], ['network', 'network'], ['notFound', null], ['cancelled', null]]) {
    r.gmail = async () => {
      throw new GmailError(kind, 'no')
    }
    await assert.rejects(r.account.call('profile', {}), { kind })
    assert.deepEqual([r.status().state, why(r)], ['signedIn', want], kind)
    r.gmail = async () => ({})
    await r.account.call('profile', {})
    assert.equal(why(r), null)
  }
})

test('Cancel, and a second Sign in, give up the one that waits', limit, async () => {
  const r = rig()
  await r.begin()
  await r.account.signIn()
  r.account.cancel()
  await settle()
  assert.deepEqual([r.asked[0].signal.aborted, r.status().state, why(r)], [true, 'signedOut', null])

  await r.account.signIn()
  await r.account.signIn()
  assert.deepEqual([r.asked.length, r.asked[1].signal.aborted, r.asked[2].signal.aborted, r.waited], [3, true, false, [100]])
  assert.equal(r.status().state, 'waiting')
  r.asked[2].yes(r.token('AT-1'))
  await settle()
  assert.equal(r.status().state, 'signedIn')
})

test('Sign out forgets it here, also one that is just coming', limit, async () => {
  const r = rig()
  await r.begin()
  await r.signIn()
  await r.account.signOut()
  assert.deepEqual(r.status(), { state: 'signedOut', email: null, hasClient: true, problem: null })
  assert.deepEqual([r.forgotten, r.kept], [['G-1'], null])
  await assert.rejects(r.account.call('profile', {}), { why: null })

  await r.account.signIn()
  const [last] = r.asked.slice(-1)
  // The daemon's answer was on its way when the person signed out.
  last.yes(r.token('AT-9', { grant: 'G-9' }))
  await r.account.signOut()
  await settle()
  assert.deepEqual([r.status().state, r.forgotten.includes('G-9'), r.kept], ['signedOut', true, null])
})

test('another client ID: the sign-in stays until there is a new one, which takes its place', limit, async () => {
  const r = rig()
  await r.begin()
  await r.signIn()
  r.values = { clientId: `9${ID}` }
  r.account.settings(r.values)
  await settle()
  assert.deepEqual([r.status().state, why(r), r.status().problem.signIn], ['signedIn', 'otherClient', true])
  await r.signIn({ grant: 'G-2' })
  assert.deepEqual([r.status().state, why(r), r.forgotten], ['signedIn', null, ['G-1']])
  assert.deepEqual(JSON.parse(r.kept).clientId, `9${ID}`)
})

test('every problem has words that say what to do, and leads only to Google’s console', () => {
  for (const w of WHYS) {
    const s = say(w)
    assert.ok(s.title && s.text.length > 15 && ['warn', 'error'].includes(s.tone), w)
    assert.doesNotMatch(`${s.title}${s.text}`, /invalid_|OAuth|token|scope|40\d/i, w)
  }
  for (const p of Object.values(PAGES)) assert.equal(new URL(p.url).origin, 'https://console.cloud.google.com')
  assert.equal(say(null), null)
  assert.equal(say('never heard of').title, say('failed').title)
})
