// The one way out: every address the plugin can call, and that nothing else goes. No request leaves this machine: `fetch`
// is a fake for the whole file.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { call, gate, GmailError, requestOf, retryOf, ROUTE_NAMES } from '../backend/http.js'

const ME = 'https://gmail.googleapis.com/gmail/v1/users/me/'
const token = 'AT-SECRET'
let asked, answer
beforeEach(() => {
  asked = []
  answer = () => new Response('{}')
  globalThis.fetch = async (url, init) => (asked.push({ url, ...init }), answer(init))
})
const reasoned = (status, reason, more = {}) => new Response(JSON.stringify({ error: { errors: [{ reason }], message: 'project 12345 of sam' } }), { status, ...more })
const why = async (work) => {
  const e = await work.then(() => assert.fail('it should have failed'), (e) => e)
  assert.ok(e instanceof GmailError, String(e))
  assert.doesNotMatch(`${e.message} ${e.stack} ${JSON.stringify(e)}`, /AT-SECRET|12345|sam/)
  return e
}

test('every address the plugin can call is one of these', { timeout: 2000 }, async () => {
  const all = {
    profile: [[{}, 'GET', 'profile']],
    history: [[{ start: '1000' }, 'GET', 'history?startHistoryId=1000&maxResults=1']],
    labels: [[{}, 'GET', 'labels']],
    threads: [
      [{ labels: ['INBOX'], q: 'newer_than:7d' }, 'GET', 'threads?maxResults=500&labelIds=INBOX&q=newer_than%3A7d'],
      [{ labels: ['Label_7&x=1'], q: 'a b', page: 'p&q#' }, 'GET', 'threads?maxResults=500&labelIds=Label_7%26x%3D1&q=a+b&pageToken=p%26q%23'],
    ],
    thread: [
      [{ thread: '18c2f' }, 'GET', 'threads/18c2f?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject'],
      [{ thread: '18c2f', full: true }, 'GET', 'threads/18c2f?format=full'],
    ],
    attachment: [[{ message: '18c2f', attachment: 'ANGjdJ_a-9'.repeat(40) }, 'GET', `messages/18c2f/attachments/${'ANGjdJ_a-9'.repeat(40)}`]],
    setUnread: [
      [{ thread: '18c2f', unread: false }, 'POST', 'threads/18c2f/modify', { removeLabelIds: ['UNREAD'] }],
      [{ thread: '18c2f', unread: true }, 'POST', 'threads/18c2f/modify', { addLabelIds: ['UNREAD'] }],
    ],
  }
  assert.deepEqual(ROUTE_NAMES, Object.keys(all), 'a new address belongs in this test')
  for (const name of ROUTE_NAMES) {
    for (const [args, method, path, body] of all[name]) {
      asked = []
      await call(name, args, { token })
      assert.equal(asked.length, 1)
      const [sent] = asked
      assert.deepEqual([sent.method, sent.url, sent.redirect], [method, ME + path, 'manual'])
      assert.deepEqual(sent.body === undefined ? undefined : JSON.parse(sent.body), body)
      assert.equal(sent.headers.authorization, `Bearer ${token}`)
      assert.ok(!sent.url.includes(token))
    }
  }
})

test('nothing but the read mark can be written, and nothing can lead elsewhere', { timeout: 2000 }, async () => {
  const read = JSON.stringify({ removeLabelIds: ['UNREAD'] })
  const no = [
    ['GET', 'https://evil.example/gmail/v1/users/me/profile'],
    ['GET', 'http://gmail.googleapis.com/gmail/v1/users/me/profile'],
    ['GET', 'https://gmail.googleapis.com.evil.example/gmail/v1/users/me/profile'],
    ['GET', 'https://a:b@gmail.googleapis.com/gmail/v1/users/me/profile'],
    ['GET', 'https://gmail.googleapis.com/gmail/v1/users/other@harbor.example/profile'],
    ['GET', `${ME}../other/profile`],
    ['GET', `${ME}%2e%2e/other`],
    ['GET', 'nonsense'],
    ['GET', `${ME}profile`, '{}'],
    ['DELETE', `${ME}threads/18c2f`],
    ['PUT', `${ME}threads/18c2f/modify`, read],
    ['POST', `${ME}threads/18c2f/trash`, read],
    ['POST', `${ME}messages/send`, '{}'],
    ['POST', `${ME}messages/18c2f/modify`, read],
    ['POST', `${ME}threads/18c2f/modify`],
    ['POST', `${ME}threads/18c2f/modify?x=1`, read],
    ['POST', `${ME}threads/18c2f/modify`, JSON.stringify({ removeLabelIds: ['INBOX'] })],
    ['POST', `${ME}threads/18c2f/modify`, JSON.stringify({ removeLabelIds: ['UNREAD', 'INBOX'] })],
    ['POST', `${ME}threads/18c2f/modify`, JSON.stringify({ addLabelIds: ['TRASH'] })],
  ]
  for (const [method, url, body] of no) assert.throws(() => gate({ method, url, body }), { kind: 'unsafe' }, `${method} ${url} ${body}`)
  for (const thread of ['', '../messages/send', 'a/b', 'a?b', 'a#b', '%2e', 'é', 'a'.repeat(65), 7, null, undefined]) {
    assert.throws(() => requestOf('setUnread', { thread, unread: true }), { kind: 'unsafe' }, String(thread))
    assert.throws(() => requestOf('thread', { thread }), { kind: 'unsafe' }, String(thread))
  }
  for (const id of ['', '../x', 'a/b', 'a?b', 'a#b', '%2e', '..', 'é', 7, null, undefined]) {
    assert.throws(() => requestOf('attachment', { message: '18c2f', attachment: id }), { kind: 'unsafe' }, String(id))
    assert.throws(() => requestOf('attachment', { message: id, attachment: 'a' }), { kind: 'unsafe' }, String(id))
  }
  assert.throws(() => requestOf('attachment', { message: '18c2f', attachment: 'a'.repeat(2049) }), { kind: 'unsafe' })
  for (const start of ['', 'x', '1&a=1', '-1', null, undefined]) assert.throws(() => requestOf('history', { start }), { kind: 'unsafe' }, String(start))
  for (const unread of [undefined, null, 'true', 1, ['INBOX']]) assert.throws(() => requestOf('setUnread', { thread: 'a', unread }), { kind: 'unsafe' })
  for (const name of ['send', 'constructor', '__proto__', '']) assert.equal((await why(call(name, {}, { token }))).kind, 'unsafe')
  assert.deepEqual(asked, [])
})

test('no other file of the plugin reaches the network or knows of its fetch', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const files = ['backend', 'views'].flatMap((d) =>
    readdirSync(join(root, d), { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name)),
  )
  assert.ok(files.length > 5)
  const out = /\bfetch\b|WebSocket|WebTransport|EventSource|XMLHttpRequest|sendBeacon|\bDeno\b|node:|\bimport\s*\(|<form|<iframe|<img/
  const name = (f) => f.slice(root.length)
  const code = (f) => readFileSync(f, 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
  assert.deepEqual(files.filter((f) => out.test(code(f))).map(name), ['backend/google.js'])
  // Pictures of strangers come from the daemon, without the token: main.ts has its call, pictures.js alone makes it.
  assert.deepEqual(files.filter((f) => /ctx\.net/.test(code(f))).map(name), ['backend/main.ts'])
  assert.deepEqual(files.filter((f) => /\bfetchPublic\(/.test(code(f))).map(name), ['backend/main.ts', 'backend/pictures.js'])
  assert.deepEqual(files.filter((f) => /import\s*{[^}]*\bsend\b[^}]*}/.test(code(f))).map(name), ['backend/http.js'])
})

test('no page puts a text in as HTML, or a link where a browser finds it', () => {
  const root = fileURLToPath(new URL('../views', import.meta.url))
  for (const f of readdirSync(root, { recursive: true }).filter((f) => /^mail.*\.(js|html)$/.test(f))) {
    const code = readFileSync(join(root, f), 'utf8')
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacent|srcdoc|DOMParser|setHTML|parseHTML|document\.write|createContextualFragment|\.href\s*=(?!=)|cssText|\bon[a-z]+\s*=\s*["']/, f)
  }
})

test('what went wrong, by Google’s reasons, in our words', { timeout: 5000 }, async () => {
  const cases = [
    [401, 'authError', 'auth'],
    [403, 'accessNotConfigured', 'apiOff'],
    [403, 'SERVICE_DISABLED', 'apiOff'],
    [403, 'insufficientPermissions', 'scope'],
    [403, 'ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'scope'],
    [403, 'rateLimitExceeded', 'busy'],
    [403, 'userRateLimitExceeded', 'busy'],
    [403, 'dailyLimitExceeded', 'busy'],
    [403, 'domainPolicy', 'refused'],
    [404, 'notFound', 'notFound'],
    [429, 'any', 'busy'],
    [500, 'backendError', 'busy'],
    [503, 'any', 'busy'],
    [400, 'any', 'bad'],
    [302, 'any', 'bad'],
  ]
  for (const [status, reason, kind] of cases) {
    answer = () => reasoned(status, reason)
    const e = await why(call('profile', {}, { token }))
    assert.deepEqual([e.kind, e.status], [kind, status], `${status} ${reason}`)
  }
  answer = () => reasoned(429, 'any', { headers: { 'retry-after': '30' } })
  assert.equal((await why(call('profile', {}, { token }))).retryMs, 30_000)
  answer = () => reasoned(503, 'any')
  assert.equal((await why(call('profile', {}, { token }))).retryMs, undefined)
  answer = () => new Response('<html>a proxy’s page</html>', { status: 403 })
  assert.equal((await why(call('profile', {}, { token }))).kind, 'refused')
})

test('Retry-After, as seconds and as a date', () => {
  const of = (more) => retryOf(new Headers(more))
  const date = 'Mon, 28 Dec 2026 12:00:00 GMT'
  assert.equal(of({}), undefined)
  assert.equal(of({ 'retry-after': '120' }), 120_000)
  // By Google's clock, not by this computer's.
  assert.equal(of({ 'retry-after': 'Mon, 28 Dec 2026 12:02:00 GMT', date }), 120_000)
  assert.equal(of({ 'retry-after': 'Mon, 28 Dec 2026 11:00:00 GMT', date }), 0)
  const soon = of({ 'retry-after': new Date(Date.now() + 60_000).toUTCString() })
  assert.ok(soon > 50_000 && soon <= 60_000, String(soon))
  for (const broken of ['', 'soon', '-5x', 'NaN']) assert.equal(of({ 'retry-after': broken, date }), undefined, broken)
  assert.equal(of({ 'retry-after': '99999999999' }), 86_400_000, 'a day at most')
})

test('an answer that is no JSON, is too long, never comes, or is given up', { timeout: 5000 }, async () => {
  answer = () => new Response('<html>')
  assert.equal((await why(call('profile', {}, { token }))).kind, 'bad')
  answer = () => new Response(' '.repeat(2000))
  assert.equal((await why(call('profile', {}, { token, maxBytes: 1000 }))).kind, 'bad')
  answer = () => {
    throw new TypeError(`error sending request for url (${ME}profile) with ${token}`)
  }
  assert.equal((await why(call('profile', {}, { token }))).kind, 'network')
  const never = ({ signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason)))
  answer = never
  assert.match((await why(call('profile', {}, { token, timeoutMs: 20 }))).message, /in time/)
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 5)
  assert.equal((await why(call('profile', {}, { token, signal: stop.signal }))).kind, 'cancelled')
  answer = () => new Response(null, { status: 204 })
  assert.equal(await call('profile', {}, { token }), null)
})
