// The only way out to Gmail with the person's token. Each address the plugin can call is a row of ROUTES, built from a
// fixed origin, so nothing a mail or an answer says can send the token elsewhere. All are GET but one: marking a thread
// read or unread, whose body is one of two constants. `gate` looks at every request once more before it goes, whatever
// built it, and test/http.test.mjs goes through every row.
//
// `gmail.modify` lets a program send and throw away mail too: Google has nothing narrower for the read mark
// (https://developers.google.com/workspace/gmail/api/auth/scopes). So the limit is here.

import { API, send } from './google.js'

const ME = '/gmail/v1/users/me/'
const TIMEOUT_MS = 20_000
const MAX_BYTES = 8 * 1024 * 1024
/** The only two bodies ever sent. */
const READ = JSON.stringify({ removeLabelIds: ['UNREAD'] })
const UNREAD = JSON.stringify({ addLabelIds: ['UNREAD'] })

/**
 * Why a request failed. The message is ours: what Google wrote is not repeated, for it can name the person's project.
 * `kind`: `auth` (the token is not taken), `apiOff`, `scope`, `refused`, `notFound`, `busy` (a limit, or a fault of
 * Google's: wait), `network`, `cancelled`, `bad` (an answer nobody can use), `unsafe` (never sent).
 */
export class GmailError extends Error {
  /** @param {string} kind @param {string} message @param {{ status?: number, retryMs?: number }} [more] */
  constructor(kind, message, more = {}) {
    super(message)
    this.name = 'GmailError'
    this.kind = kind
    this.status = more.status
    this.retryMs = more.retryMs
  }
}

const unsafe = (what) => new GmailError('unsafe', `${what}: nothing was sent`)

function idOf(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw unsafe('not an id of Gmail’s')
  return id
}

function unreadBody(unread) {
  if (typeof unread !== 'boolean') throw unsafe('unread is true or false')
  return unread ? UNREAD : READ
}

/** Every address the plugin can call. */
const ROUTES = {
  /** Whose mailbox it is: { emailAddress, … }. */
  profile: { method: 'GET', path: () => 'profile' },
  /** Marks a thread read or unread: { thread, unread }. */
  setUnread: { method: 'POST', path: (a) => `threads/${idOf(a.thread)}/modify`, body: (a) => unreadBody(a.unread) },
}
export const ROUTE_NAMES = Object.keys(ROUTES)

/** Refuses all but a GET below the person's own mailbox, and the one write with one of its two bodies. */
export function gate({ method, url, body }) {
  let u
  try {
    u = new URL(url)
  } catch {
    throw unsafe('not an address')
  }
  if (u.origin !== API || u.username || u.password || u.hash || !u.pathname.startsWith(ME) || /%|\/\//.test(u.pathname)) {
    throw unsafe('not an address of the person’s own mailbox')
  }
  if (method === 'GET' && body === undefined) return
  const write = method === 'POST' && /^threads\/[A-Za-z0-9_-]{1,64}\/modify$/.test(u.pathname.slice(ME.length)) && u.search === ''
  if (!write || (body !== READ && body !== UNREAD)) throw unsafe('the read mark is all this plugin changes')
}

/** The request of a route, checked: { method, url, body? }. */
export function requestOf(name, args = {}) {
  if (!Object.hasOwn(ROUTES, name)) throw unsafe('no such call')
  const route = ROUTES[name]
  const request = { method: route.method, url: `${API}${ME}${route.path(args)}` }
  if (route.body) request.body = route.body(args)
  gate(request)
  return request
}

/**
 * Calls a route with the person's access token, and answers its JSON.
 * @param {string} name a key of ROUTES @param {object} args
 * @param {{ token: string, signal?: AbortSignal, timeoutMs?: number, maxBytes?: number }} o
 */
export async function call(name, args, { token, signal, timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES }) {
  const { method, url, body } = requestOf(name, args)
  const late = AbortSignal.timeout(timeoutMs)
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  let res, text
  try {
    // A redirect is never followed: the token would go along.
    res = await send(url, { method, headers, body, redirect: 'manual', signal: signal ? AbortSignal.any([signal, late]) : late })
    text = await readText(res, maxBytes)
  } catch (e) {
    if (e instanceof GmailError) throw e
    if (signal?.aborted) throw new GmailError('cancelled', 'The request was given up.')
    // The cause is left out: it can name the address asked for.
    throw new GmailError('network', late.aborted ? 'Gmail did not answer in time.' : 'Gmail cannot be reached.')
  }
  if (!res.ok) throw refusal(res, text)
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    throw new GmailError('bad', 'Gmail’s answer cannot be read.', { status: res.status })
  }
}

async function readText(res, max) {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      void reader.cancel().catch(() => {})
      throw new GmailError('bad', 'Gmail’s answer is too long.', { status: res.status })
    }
    chunks.push(value)
  }
  return await new Blob(chunks).text()
}

/**
 * An answer that is no success, by its status and Google's reasons.
 * https://developers.google.com/workspace/gmail/api/guides/handle-errors (401, the limits, 5xx) and
 * https://github.com/googleapis/googleapis/blob/master/google/api/error_reason.proto (the names in capitals).
 */
function refusal(res, text) {
  const status = res.status
  const is = (...names) => reasonsOf(text).some((r) => names.includes(r))
  if (status === 401) return new GmailError('auth', 'Gmail does not take the sign-in.', { status })
  if (status === 429 || status >= 500 || (status === 403 && is('rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded'))) {
    const seconds = Number(res.headers.get('retry-after') ?? NaN)
    return new GmailError('busy', 'Gmail asks to wait.', { status, retryMs: seconds >= 0 ? seconds * 1000 : undefined })
  }
  if (status === 403 && is('accessNotConfigured', 'SERVICE_DISABLED')) {
    return new GmailError('apiOff', 'The Gmail API is off in the Google app.', { status })
  }
  if (status === 403 && is('insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT')) {
    return new GmailError('scope', 'The sign-in gives no access to mail.', { status })
  }
  if (status === 404) return new GmailError('notFound', 'It is no longer in Gmail.', { status })
  if (status === 403) return new GmailError('refused', 'Gmail refuses access to this mailbox.', { status })
  return new GmailError('bad', `Gmail answered ${status}.`, { status })
}

/** Google's reasons in an error's body: `errors[].reason` and `details[].reason`. */
function reasonsOf(text) {
  try {
    const { errors, details } = JSON.parse(text).error
    return [errors, details].flatMap((list) => (Array.isArray(list) ? list.map((x) => x?.reason) : []))
  } catch {
    return []
  }
}
