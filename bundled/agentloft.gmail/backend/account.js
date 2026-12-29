// The one Google account: signing in and out, who it is, what is wrong, and the access token for http.js.
//
// The daemon signs in and keeps the refresh token (ADR 0026); here there is only its grant's id. The access token is in
// memory alone, and is renewed a minute before it ends. What has to outlive a stop (the grant, whose mailbox it is, which
// client ID it came from, why it ended) is one record in the secret store. `ctx.storage` only ever has one mark: that the
// person signed out while that store was locked. No token, secret or address is in an error or in the log.
//
// The order of things, whatever else is running:
// - The store is read once. After that this file knows best, and the store is written from it, one write at a time.
// - Cancel, Sign out and a new Sign in end a sign-in on its way at any point (`#turn`), and it gives its grant back. The
//   account that was there stays until the new one is known at Gmail and kept; only then is its own grant forgotten.
// - A call to Gmail belongs to the account it began with (`#over`): once that one is gone, nothing more is sent for it, and
//   nobody gets its answer.

import { call, GmailError, ofOne } from './http.js'
import { AUTH_URL, TOKEN_URL } from './google.js'
import { say } from './words.js'

/**
 * Reading mail and the read mark. Google calls it "restricted", as it does `gmail.readonly`, which cannot mark; there is no
 * narrower one (https://developers.google.com/workspace/gmail/api/auth/scopes). http.js holds what it is used for.
 */
export const SCOPE = 'https://www.googleapis.com/auth/gmail.modify'
const RECORD = 'account'
/** In `ctx.storage`, and says nothing but this: the record in the secret store is of somebody who signed out. */
const LEFT = 'signedOut'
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
const AT_REFRESH = { invalidGrant: 'ended', invalidClient: 'wrongClient', notFound: 'lost', locked: 'locked', denied: 'refused' }
/** With these the grant is of no more use. */
const ENDS = new Set(['ended', 'wrongClient', 'lost'])
/** Why a call to Gmail failed, when the person should know. */
const AT_GMAIL = { auth: 'ended', apiOff: 'apiOff', scope: 'noAccess', refused: 'refused', busy: 'wait', network: 'network', bad: 'odd' }
/** An answer of Gmail's shows that these are over. How a sign-in went is not among them. */
const OVER_BY_ANSWER = new Set(['apiOff', 'noAccess', 'refused', 'wait', 'network', 'odd', 'locked'])

/** There is no token to call Gmail with; `why` is one of words.js. */
export class AccountError extends Error {
  constructor(why) {
    super(say(why)?.title ?? 'Not signed in to Google.')
    this.name = 'AccountError'
    this.why = why
  }
}

/** Why a call failed, as one of words.js; none for one that was given up. */
export const whyFailed = (e) => (e instanceof AccountError ? e.why : AT_GMAIL[e?.kind])

/** Google's client IDs all end so: a wrong one shows an error on Google's own page, which never comes back here. */
const isClientId = (id) => /^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)
const text = (v) => (typeof v === 'string' ? v.trim() : '')
/** Whose mailbox a `profile` is, when it says so. */
const emailOf = (profile) => {
  const email = text(profile?.emailAddress)
  return email.length <= 320 ? email : ''
}
const accessOf = (token) => ({ token: token.accessToken, until: Date.parse(token.expiresAt) })

export class Account {
  /**
   * { clientId, grant?, email?, owner?, ended? }: as kept in the secret store. `owner` is a mark of its own for whose list of
   * mail is kept (keep.js): the same one for as long as the person signs in to one address, and without a meaning elsewhere.
   */
  #record = null
  /** Aborted when `#record` is no longer the account. */
  #over = new AbortController()
  #access = null
  #renewing = null
  /** The sign-in that waits, to give it up. */
  #waiting = null
  /** Counts sign-ins, cancels and sign-outs: what an earlier one still brings is not taken. */
  #turn = 0
  #problem = null
  #checking = null
  /** What the secret store still needs: to be read once, a sign-out to be finished, the record to be written. */
  #unread = true
  #leaving = false
  #unsaved = false
  #line = Promise.resolve()
  #clientId = ''
  #hasClient = false
  /** The client Google, or a look at it, did not take: another one is worth a new try. */
  #tried = null
  #o

  /**
   * @param {{ oauth: object, secrets: object, storage: object, settings: object, changed: () => void, held?: (ms: number) => void, call?: typeof call,
   *   now?: () => number, wait?: (ms: number) => Promise<void>, mark?: () => string }} o `held` is told how long Gmail asks to be left alone
   */
  constructor(o) {
    this.#o = { call, held: () => {}, now: Date.now, mark: () => crypto.randomUUID(), wait: (ms) => new Promise((go) => setTimeout(go, ms)), ...o }
  }

  /** Whether there is a sign-in to call Gmail with, also while the person makes another. */
  get signedIn() {
    return Boolean(this.#record?.grant)
  }

  /**
   * Whose list of mail may be shown: a mark, which stays when Google ends the sign-in; `null` after Sign out; `undefined` when
   * nobody knows yet, for the store was never read.
   */
  get owner() {
    return this.#unread && !this.#leaving ? undefined : (this.#record?.owner ?? null)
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
    await this.#open()
    await this.look()
  }

  /** Does what the secret store still needs. Answers whether it could. */
  #open() {
    return this.#inLine(async () => {
      const { secrets, storage } = this.#o
      try {
        if (this.#unread) this.#leaving ||= Boolean(await storage.get(LEFT))
        if (this.#leaving) await this.#leave()
        else if (this.#unread) {
          const record = recordOf(await secrets.get(RECORD))
          if (record?.grant && !record.owner) {
            record.owner = this.#o.mark()
            await secrets.set(RECORD, JSON.stringify(record))
          }
          this.#become(record)
        }
        else if (this.#unsaved && !(await this.#write())) throw new Error('not written')
        this.#unread = false
        if (this.#problem === 'locked' || this.#problem === 'leaving') this.#problem = null
        return true
      } catch {
        this.#problem = this.#leaving ? 'leaving' : 'locked'
        return false
      }
    })
  }

  get #settled() {
    return !this.#unread && !this.#leaving && !this.#unsaved
  }

  /** Removes the sign-in from the store. The mark comes first, so that no stop on the way brings the sign-in back. */
  async #leave() {
    const { oauth, secrets, storage } = this.#o
    await storage.set(LEFT, true).catch(() => {})
    const grant = recordOf(await secrets.get(RECORD))?.grant
    if (grant) {
      await oauth.forget(grant).catch((e) => {
        if (e?.reason !== 'notFound') throw e
      })
    }
    await secrets.delete(RECORD)
    await storage.delete(LEFT)
    this.#leaving = false
    this.#unsaved = false
  }

  /** The settings, now and after each change. */
  settings(values) {
    const id = text(values?.clientId)
    if (id === this.#clientId) return
    this.#clientId = id
    void this.look()
  }

  /** Whether the client is filled in: a saved secret tells nobody, so this is asked for when somebody looks. */
  async look() {
    const client = await this.#client().catch(() => null)
    // With the store locked nobody knows whether there is a secret.
    this.#hasClient = client ? client.id !== '' && client.secret !== '' : this.#clientId !== ''
    if (client) this.#seen(client)
    this.#o.changed()
  }

  /** What was wrong with the client is over once the person changed it. */
  #seen(client) {
    const ended = this.#record?.ended === 'wrongClient'
    if (this.#problem === 'noClient' && this.#hasClient) this.#problem = null
    if (!ended && this.#problem !== 'badId' && this.#problem !== 'wrongClient') return
    const was = this.#tried ?? (ended ? { id: this.#record.clientId, secret: client.secret } : client)
    if (was.id === client.id && was.secret === client.secret) {
      this.#tried = client
      return
    }
    this.#tried = null
    if (this.#problem === 'badId' || this.#problem === 'wrongClient') this.#problem = null
    if (ended) {
      const { ended: _, ...rest } = this.#record
      this.#become(rest)
      void this.#inLine(() => this.#write())
    }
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
      if (!this.#settled && !(await this.#open())) why = this.#problem
      client = await this.#client()
      why ??= !client.id || !client.secret ? 'noClient' : isClientId(client.id) ? null : 'badId'
    } catch {
      why ??= 'locked'
    }
    if (turn !== this.#turn) return { started: false }
    earlier?.abort()
    this.#waiting = null
    this.#tried = client ?? null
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
      // `offline` for a token that can be renewed, and `consent` so that Google asks each time, and gives one each time:
      // https://developers.google.com/identity/protocols/oauth2/web-server#creatingclient
      params: { access_type: 'offline', prompt: 'consent' },
    }
    void this.#finish(turn, client.id, mine.signal, this.#o.oauth.authorize(provider, { signal: mine.signal }))
    this.#o.changed()
    return { started: true }
  }

  /** From Google's answer to the account. Until it is kept, Cancel and Sign out leave nothing of it. */
  async #finish(turn, clientId, signal, signingIn) {
    let token
    try {
      token = await signingIn
    } catch (e) {
      return this.#stop(turn, AT_SIGN_IN[e?.reason] ?? (e?.code === 'limited' ? 'limited' : 'failed'))
    }
    if (turn !== this.#turn) return this.#forget(token.grant)
    const record = { clientId, grant: token.grant }
    let problem = null
    if (token.grantedScopes.includes(SCOPE)) {
      try {
        const email = emailOf(await this.#o.call('profile', {}, { token: token.accessToken, signal }))
        if (email) record.email = email
      } catch (e) {
        problem = AT_GMAIL[e?.kind] ?? 'odd'
      }
    } else problem = 'noAccess'
    // A new token that opens nothing is no sign-in. With any other problem it is one, and Check again may find it over.
    if (problem === 'noAccess' || problem === 'ended') {
      this.#stop(turn, problem === 'ended' ? 'failed' : problem)
      return this.#forget(token.grant)
    }
    if (await this.#keep(turn, record, accessOf(token), problem)) return
    this.#stop(turn, 'locked')
    await this.#forget(token.grant)
  }

  /** Puts a new account in the place of the one there. Answers false when it could not be kept, or is no longer wanted. */
  async #keep(turn, record, access, problem) {
    const { secrets } = this.#o
    let earlier
    const kept = await this.#inLine(async () => {
      if (turn !== this.#turn) return false
      earlier = this.#record
      record.owner = earlier?.owner && record.email && earlier.email === record.email ? earlier.owner : this.#o.mark()
      try {
        await secrets.set(RECORD, JSON.stringify(record))
      } catch {
        return false
      }
      if (turn !== this.#turn) {
        // Given up meanwhile: back to what was there, which a sign-out still has to find.
        await (earlier ? secrets.set(RECORD, JSON.stringify(earlier)) : secrets.delete(RECORD)).catch(() => (this.#unsaved = true))
        return false
      }
      this.#become(record, access)
      this.#waiting = null
      this.#problem = problem
      this.#o.changed()
      return true
    })
    if (kept && earlier?.grant) await this.#forget(earlier.grant)
    return kept
  }

  /** The sign-in of this turn ended without an account. */
  #stop(turn, why) {
    if (turn !== this.#turn) return
    this.#waiting = null
    this.#fail(why)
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
    this.#problem = null
    this.#leaving = true
    this.#become(null)
    // Before the store is done with it: nothing of the account shows from here on.
    this.#o.changed()
    await this.#open()
    this.#o.changed()
  }

  /** Asks Gmail whose mailbox it is: whether all works, and what is wrong when it does not. Never rejects. */
  check() {
    const { signal } = this.#over
    if (this.#checking?.signal !== signal) {
      const mine = { signal, done: this.#check().finally(() => this.#checking === mine && (this.#checking = null)) }
      this.#checking = mine
    }
    return this.#checking.done
  }

  async #check() {
    if (!this.#settled) {
      await this.start()
      if (!this.#settled) return
    }
    const problem = this.#problem
    if (!this.signedIn) return
    try {
      await this.call('profile', {})
      // Somebody looks, and it works: how the last sign-in went is old news.
      if (this.#problem === problem) this.#problem = null
      this.#o.changed()
    } catch {
      // `call` has said what is wrong.
    }
  }

  /**
   * Calls Gmail (http.js) with a live token, once more with a new one when Gmail does not take it. A failure the person
   * should know of becomes the account's problem, and is thrown all the same; an answer ends the problem. When the account
   * changes meanwhile it fails as `cancelled`: nothing is sent with the new one's token. `alone` is for a call about one thread:
   * what may be about that thread alone (`ofOne`) is the caller's to judge.
   */
  async call(name, args, { alone = false, ...options } = {}) {
    const account = { record: this.#record, signal: this.#over.signal }
    try {
      const answer = await this.#ask(account, name, args, options)
      stillThere(account.signal)
      if (name === 'profile') await this.#met(account.record, answer)
      stillThere(account.signal)
      if (OVER_BY_ANSWER.has(this.#problem)) {
        this.#problem = null
        this.#o.changed()
      }
      return answer
    } catch (e) {
      stillThere(account.signal)
      if (e?.kind === 'busy' && e.retryMs) this.#o.held(e.retryMs)
      const why = alone && ofOne(e) ? null : whyFailed(e)
      if (why && account.record?.grant) {
        if (ENDS.has(why)) await this.#end(why)
        else this.#fail(why)
      }
      throw e
    }
  }

  /** Whose mailbox it is, when the sign-in could not say it, or it has another address by now. */
  async #met(record, profile) {
    const email = emailOf(profile)
    if (!email || email === record.email) return
    record.email = email
    this.#o.changed()
    await this.#inLine(() => this.#write())
  }

  async #ask(account, name, args, options) {
    const signal = options.signal ? AbortSignal.any([options.signal, account.signal]) : account.signal
    const send = async (token) => {
      stillThere(account.signal)
      return await this.#o.call(name, args, { ...options, token, signal })
    }
    const token = await this.#token(account)
    try {
      return await send(token)
    } catch (e) {
      stillThere(account.signal)
      if (e?.kind !== 'auth') throw e
      if (this.#access?.token === token) this.#access = null
      return await send(await this.#token(account))
    }
  }

  async #token({ record, signal }) {
    if (!record?.grant) throw new AccountError(record?.ended ?? null)
    if (this.#access && this.#access.until - this.#o.now() > EARLY_MS) return this.#access.token
    // One renewal for all that wait.
    if (!this.#renewing) {
      const renewing = this.#renew(record.grant, signal).finally(() => this.#renewing === renewing && (this.#renewing = null))
      this.#renewing = renewing
    }
    return await this.#renewing
  }

  async #renew(grant, signal) {
    let fresh
    try {
      fresh = await this.#o.oauth.refresh(grant, { signal })
    } catch (e) {
      throw new AccountError(AT_REFRESH[e?.reason] ?? 'network')
    }
    if (!signal.aborted) this.#access = accessOf(fresh)
    return fresh.accessToken
  }

  /** Google, or the store, no longer has the sign-in: only why is kept, for after a restart too. */
  async #end(why) {
    const { grant, ended: _, ...rest } = this.#record
    this.#become({ ...rest, ended: why })
    this.#problem = null
    this.#o.changed()
    await Promise.all([this.#forget(grant), this.#inLine(() => this.#write())])
    if (why !== 'wrongClient') return
    this.#tried = null
    await this.look()
  }

  /** Another account, or none: what still runs for the one before is given up. */
  #become(record, access = null) {
    this.#over.abort()
    this.#over = new AbortController()
    this.#record = record
    this.#access = access
    this.#renewing = null
  }

  #fail(why) {
    this.#problem = why
    this.#o.changed()
  }

  /** One at a time, in the order asked for: what reads or writes the record. */
  #inLine(work) {
    const done = this.#line.then(work)
    this.#line = done.catch(() => {})
    return done
  }

  /** Writes the record as it is now. Answers whether it could. */
  async #write() {
    // A sign-out needs the one in the store: it names the grant to forget.
    if (this.#leaving) return false
    const { secrets } = this.#o
    try {
      await (this.#record ? secrets.set(RECORD, JSON.stringify(this.#record)) : secrets.delete(RECORD))
      this.#unsaved = false
    } catch {
      this.#unsaved = true
    }
    return !this.#unsaved
  }

  async #forget(grant) {
    // Nothing more can be done about one the store does not let go of.
    await this.#o.oauth.forget(grant).catch(() => {})
  }
}

/** Throws once the account of a call is gone. */
function stillThere(signal) {
  if (signal.aborted) throw new GmailError('cancelled', 'The account changed meanwhile.')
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
