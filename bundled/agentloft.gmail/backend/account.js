// The one Google account: signing in and out, who it is, what is wrong, and the access token for http.js.
//
// The daemon signs in and keeps the refresh token (ADR 0026); here there is only its grant's id. The access token is in
// memory alone, and is renewed a minute before it ends. What has to outlive a stop (the grant, whose mailbox it is, which
// client ID it came from, why it ended) is one record in the secret store, never in `ctx.storage`. No token, secret or
// address is in an error or in the log.

import { call } from './http.js'
import { AUTH_URL, TOKEN_URL } from './google.js'
import { say } from './words.js'

/**
 * Reading mail and the read mark. Google calls it "restricted", as it does `gmail.readonly`, which cannot mark; there is no
 * narrower one (https://developers.google.com/workspace/gmail/api/auth/scopes). http.js holds what it is used for.
 */
export const SCOPE = 'https://www.googleapis.com/auth/gmail.modify'
const RECORD = 'account'
/** A token is renewed this long before it ends. */
const EARLY_MS = 60_000
/** How long the daemon gets to let go of a sign-in given up, before the next one. */
const LET_GO_MS = 100

/** Why the daemon's oauth refused, as our reasons. */
const AT_SIGN_IN = {
  denied: 'denied',
  invalidClient: 'wrongClient',
  timeout: 'timeout',
  locked: 'locked',
  elsewhere: 'elsewhere',
  busy: 'busy',
  noClick: 'noClick',
  noClient: 'noClick',
  noGesture: 'noClick',
}
const AT_REFRESH = { invalidGrant: 'ended', invalidClient: 'wrongClient', notFound: 'lost', locked: 'locked' }
/** With these the grant is of no more use. */
const ENDS = new Set(['ended', 'wrongClient', 'lost'])
/** Why a call to Gmail failed, when the person should know. */
const AT_GMAIL = { auth: 'ended', apiOff: 'apiOff', scope: 'noAccess', refused: 'refused', busy: 'wait', network: 'network', bad: 'wait' }
/** These are over once the person changed the client. */
const OF_CLIENT = new Set(['noClient', 'badId', 'wrongClient'])

/** There is no token to call Gmail with; `why` is one of words.js. */
export class AccountError extends Error {
  constructor(why) {
    super(say(why)?.title ?? 'Not signed in to Google.')
    this.name = 'AccountError'
    this.why = why
  }
}

/** Google's client IDs all end so: a wrong one shows an error on Google's own page, which never comes back here. */
const isClientId = (id) => /^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)
const text = (v) => (typeof v === 'string' ? v.trim() : '')

export class Account {
  /** { clientId, grant?, email?, ended? }: as kept in the secret store. */
  #record = null
  #access = null
  #renewing = null
  /** The sign-in that waits, to give it up. */
  #waiting = null
  /** Counts sign-ins, cancels and sign-outs: what an earlier one still brings is not taken. */
  #turn = 0
  #problem = null
  #checking = null
  #saving = Promise.resolve()
  #clientId = ''
  #hasClient = false
  #o

  /**
   * @param {{ oauth: object, secrets: object, settings: object, changed: () => void, call?: typeof call, now?: () => number,
   *   wait?: (ms: number) => Promise<void> }} o
   */
  constructor(o) {
    this.#o = { call, now: Date.now, wait: (ms) => new Promise((go) => setTimeout(go, ms)), ...o }
  }

  /** What the settings page and Inbox show. */
  status() {
    const r = this.#record
    const signedIn = Boolean(r?.grant)
    const other = signedIn && this.#clientId !== '' && r.clientId !== this.#clientId
    const badId = !signedIn && this.#clientId !== '' && !isClientId(this.#clientId)
    const why = this.#problem ?? r?.ended ?? (badId ? 'badId' : other ? 'otherClient' : null)
    return {
      state: this.#waiting ? 'waiting' : signedIn ? 'signedIn' : 'signedOut',
      email: signedIn ? (r.email ?? null) : null,
      hasClient: this.#hasClient,
      problem: this.#waiting ? null : say(why),
    }
  }

  /** Reads what is kept. */
  async start() {
    try {
      this.#record = recordOf(await this.#o.secrets.get(RECORD))
      if (this.#problem === 'locked') this.#problem = null
    } catch {
      this.#problem = 'locked'
    }
    await this.look()
  }

  /** The settings, now and after each change. */
  settings(values) {
    const id = text(values?.clientId)
    if (id === this.#clientId) return
    this.#clientId = id
    if (OF_CLIENT.has(this.#problem)) this.#problem = null
    void this.look()
  }

  /** Whether the client is filled in: a saved secret tells nobody, so this is asked for when somebody looks. */
  async look() {
    const { id, secret } = await this.#client().catch(() => ({ id: '', secret: '' }))
    this.#hasClient = id !== '' && secret !== ''
    if (this.#problem === 'noClient' && this.#hasClient) this.#problem = null
    this.#o.changed()
  }

  async #client() {
    const [values, secret] = await Promise.all([this.#o.settings.get(), this.#o.settings.secret('clientSecret')])
    return { id: text(values?.clientId), secret: text(secret) }
  }

  /**
   * Opens Google's page for the person's click, and answers once the daemon was asked: call it inside the handler of that
   * click. How it ended comes as `changed`. One that waits already is given up: its page may be closed.
   */
  async signIn() {
    const turn = ++this.#turn
    const earlier = this.#waiting
    let client, why
    try {
      client = await this.#client()
      why = !client.id || !client.secret ? 'noClient' : isClientId(client.id) ? null : 'badId'
    } catch {
      why = 'locked'
    }
    if (turn !== this.#turn) return { started: false }
    earlier?.abort()
    this.#waiting = null
    if (why) {
      this.#fail(why)
      return { started: false }
    }
    if (earlier) await this.#o.wait(LET_GO_MS)
    if (turn !== this.#turn) return { started: false }
    this.#hasClient = true
    const mine = new AbortController()
    this.#waiting = mine
    this.#problem = null
    const provider = {
      authUrl: AUTH_URL,
      tokenUrl: TOKEN_URL,
      clientId: client.id,
      clientSecret: client.secret,
      scopes: [SCOPE],
      // `offline` for a token that can be renewed, and `consent` so that a box left out last time is asked for again:
      // https://developers.google.com/identity/protocols/oauth2/web-server#creatingclient
      params: { access_type: 'offline', prompt: 'consent' },
    }
    void this.#finish(turn, client.id, this.#o.oauth.authorize(provider, { signal: mine.signal }))
    this.#o.changed()
    return { started: true }
  }

  async #finish(turn, clientId, signingIn) {
    let token
    try {
      token = await signingIn
    } catch (e) {
      if (turn !== this.#turn) return
      this.#waiting = null
      this.#fail(AT_SIGN_IN[e?.reason] ?? (e?.code === 'limited' ? 'limited' : 'failed'))
      return
    }
    // The person signed out, or began again, while this one was on its way.
    if (turn !== this.#turn) return this.#forget(token.grant)
    if (!token.grantedScopes.includes(SCOPE)) {
      this.#waiting = null
      this.#fail('noAccess')
      return this.#forget(token.grant)
    }
    const earlier = this.#record
    const record = { clientId, grant: token.grant }
    this.#record = record
    this.#access = { token: token.accessToken, until: Date.parse(token.expiresAt) }
    const saved = await this.#save()
    // Signed out meanwhile: that has forgotten the grant.
    if (this.#record !== record) return
    if (!saved) {
      this.#record = earlier
      this.#access = null
      await this.#forget(token.grant)
      if (turn !== this.#turn) return
      this.#waiting = null
      this.#fail('locked')
      return
    }
    if (earlier?.grant) await this.#forget(earlier.grant)
    // Shown as signed in once it is known who that is.
    await this.#checking
    await this.check()
    if (turn !== this.#turn) return
    this.#waiting = null
    this.#o.changed()
  }

  /** Gives up the sign-in that waits. */
  cancel() {
    if (!this.#waiting) return
    this.#turn++
    this.#waiting.abort()
    this.#waiting = null
    this.#o.changed()
  }

  /** Forgets the sign-in here. Google is not told: the person's account there stays as it is. */
  async signOut() {
    this.#turn++
    this.#waiting?.abort()
    this.#waiting = null
    const grant = this.#record?.grant
    this.#record = null
    this.#access = null
    this.#problem = null
    if (grant) await this.#forget(grant)
    if (!(await this.#save())) this.#problem = 'locked'
    this.#o.changed()
  }

  /** Asks Gmail whose mailbox it is: whether all works, and what is wrong when it does not. Never rejects. */
  check() {
    this.#checking ??= this.#check().finally(() => (this.#checking = null))
    return this.#checking
  }

  async #check() {
    if (this.#problem === 'locked') await this.start()
    const record = this.#record
    if (!record?.grant) return
    try {
      const profile = await this.call('profile', {})
      if (this.#record !== record) return
      const email = text(profile?.emailAddress)
      if (email !== '' && email.length <= 320 && email !== record.email) {
        record.email = email
        await this.#save()
      }
      this.#o.changed()
    } catch {
      // `call` has said what is wrong.
    }
  }

  /**
   * Calls Gmail (http.js) with a live token, once more with a new one when Gmail does not take it. A failure the person
   * should know of becomes the account's problem, and is thrown all the same; an answer ends the problem.
   */
  async call(name, args, options = {}) {
    const record = this.#record
    try {
      const answer = await this.#ask(name, args, options)
      if (this.#problem && this.#record === record) {
        this.#problem = null
        this.#o.changed()
      }
      return answer
    } catch (e) {
      const why = e instanceof AccountError ? e.why : AT_GMAIL[e?.kind]
      if (why && record?.grant && this.#record === record) {
        if (ENDS.has(why)) await this.#end(why)
        else this.#fail(why)
      }
      throw e
    }
  }

  async #ask(name, args, options) {
    const token = await this.#token()
    try {
      return await this.#o.call(name, args, { ...options, token })
    } catch (e) {
      if (e?.kind !== 'auth') throw e
      if (this.#access?.token === token) this.#access = null
      return await this.#o.call(name, args, { ...options, token: await this.#token() })
    }
  }

  async #token() {
    const grant = this.#record?.grant
    if (!grant) throw new AccountError(this.#record?.ended ?? null)
    if (this.#access && this.#access.until - this.#o.now() > EARLY_MS) return this.#access.token
    // One renewal for all that wait.
    if (this.#renewing?.grant !== grant) {
      const renewing = { grant, token: this.#renew(grant).finally(() => this.#renewing === renewing && (this.#renewing = null)) }
      this.#renewing = renewing
    }
    return await this.#renewing.token
  }

  async #renew(grant) {
    let fresh
    try {
      fresh = await this.#o.oauth.refresh(grant)
    } catch (e) {
      throw new AccountError(AT_REFRESH[e?.reason] ?? 'network')
    }
    if (this.#record?.grant === grant) this.#access = { token: fresh.accessToken, until: Date.parse(fresh.expiresAt) }
    return fresh.accessToken
  }

  /** Google, or the store, no longer has the sign-in: only why is kept, for after a restart too. */
  async #end(why) {
    const { grant, clientId } = this.#record
    this.#record = { clientId, ended: why }
    this.#access = null
    this.#problem = null
    this.#o.changed()
    await Promise.all([this.#forget(grant), this.#save()])
  }

  #fail(why) {
    this.#problem = why
    this.#o.changed()
  }

  /** Writes the record as it is when its turn comes, so the last state is what is kept. Answers whether it could. */
  #save() {
    const { secrets } = this.#o
    const saved = this.#saving.then(async () => {
      try {
        await (this.#record ? secrets.set(RECORD, JSON.stringify(this.#record)) : secrets.delete(RECORD))
        return true
      } catch {
        return false
      }
    })
    this.#saving = saved
    return saved
  }

  async #forget(grant) {
    // Nothing more can be done about one the store does not let go of.
    await this.#o.oauth.forget(grant).catch(() => {})
  }
}

/** What is kept, when it can be read. */
function recordOf(kept) {
  try {
    const r = JSON.parse(kept)
    return typeof r?.clientId === 'string' ? r : null
  } catch {
    return null
  }
}
