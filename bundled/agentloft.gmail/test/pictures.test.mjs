// Pictures: what counts as one, and what stops them. That a private address is refused, also after a redirect, is agentloft's own
// (`fetchPublic`); client/e2e/gmail-mail.spec.ts sees it refused.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LIMIT, loadPictures, pictureOf } from '../backend/pictures.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const png = (w = 1, h = 1, size) => {
  const b = Buffer.from(PNG, 'base64')
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return new Uint8Array(size ? Buffer.concat([b, Buffer.alloc(size - b.length)]) : b)
}
const bytes = (...parts) => new Uint8Array(Buffer.concat(parts.map((p) => Buffer.from(p))))
const GIF = bytes('GIF89a', [2, 0, 3, 0, 0, 0, 0, 0x2c, 0, 0, 0, 0, 2])
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 5, 0, 4, 1, 1, 0x11, 0])
const WEBP = bytes('RIFF', [30, 0, 0, 0], 'WEBPVP8X', [10, 0, 0, 0, 0, 0, 0, 0, 6, 0, 0, 7, 0, 0])

test('a picture is known by its bytes, never by its name or type; SVG and pages are none', () => {
  assert.deepEqual(pictureOf(png(4, 5)), { type: 'image/png', width: 4, height: 5 })
  assert.deepEqual(pictureOf(GIF), { type: 'image/gif', width: 2, height: 3 })
  assert.deepEqual(pictureOf(JPEG), { type: 'image/jpeg', width: 4, height: 5 })
  assert.deepEqual(pictureOf(WEBP), { type: 'image/webp', width: 7, height: 8 })
  for (const no of [bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'), bytes('<?xml version="1.0"?><svg/>'), bytes('<!doctype html>'), bytes('%PDF-1.7'), bytes(''), bytes('GIF89a'), bytes([0xff, 0xd8, 0xff]), png(0, 5), png(50_000, 2), png(11_000, 11_000)]) assert.equal(pictureOf(no), null)
  // Cut anywhere, a picture is one or none, and never throws.
  for (const whole of [png(), GIF, JPEG, WEBP]) for (let n = 0; n < whole.length; n++) pictureOf(whole.slice(0, n))
})

const run = async (wanted, o = {}) => {
  const got = []
  const asked = []
  const r = await loadPictures(wanted, {
    fetchPublic: async (url, how) => (asked.push([url, how.maxBytes]), o.web(url, how)),
    ask: async (args) => (asked.push(args), o.mail(args)),
    put: async (b, type) => ({ type, size: b.length }),
    got: (id, p) => got.push([id, p.ref.type]),
    signal: new AbortController().signal,
    ...o,
  })
  return { ...r, got: got.sort(), asked }
}
const web = (n) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, web: `https://x.org/${i}` }))

test('from the web, from Gmail and from the text; what is refused, is no picture or is not there stays out', async () => {
  const answers = {
    'https://x.org/0': async () => ({ status: 200, bytes: png() }),
    'https://x.org/1': async () => ({ status: 200, bytes: bytes('<svg/>') }),
    'https://x.org/2': async () => ({ status: 404, bytes: png() }),
    'https://x.org/3': async () => Promise.reject(Object.assign(new Error('private'), { code: 'refused' })),
  }
  const r = await run([...web(4), { id: 'a', attachment: { message: 'm', attachment: 'x' }, size: 9 }, { id: 'b', attachment: { message: 'm', attachment: 'y' }, size: LIMIT.each + 1 }, { id: 'c', data: PNG }, { id: 'd', data: '!!' }], {
    web: (url) => answers[url](),
    mail: async () => ({ data: Buffer.from(GIF).toString('base64url') }),
  })
  assert.deepEqual(r.got, [['a', 'image/gif'], ['c', 'image/png'], ['p0', 'image/png']])
  assert.deepEqual([r.failed.sort(), r.later], [['b', 'd', 'p1', 'p2', 'p3'], false])
  assert.equal(r.asked.filter((a) => a.attachment).length, 1, 'one that is too large is not asked for')
  assert.equal(r.asked[0][1], LIMIT.each)
})

test('count, size of one, size of all, a few at once, and time', async () => {
  const small = { ...LIMIT, count: 5, each: 1000, all: 2500, atOnce: 2 }
  let now = 0
  let most = 0
  const answer = (size) => async () => {
    most = Math.max(most, ++now)
    await new Promise((go) => setTimeout(go, 2))
    now--
    return { status: 200, bytes: png(1, 1, size) }
  }
  const many = await run(web(8), { limit: small, web: answer(100) })
  assert.deepEqual([many.got.length, many.failed.length, many.rest, many.asked.length, most], [5, 0, 3, 5, 2], 'the others wait for the next press')
  const large = await run(web(5), { limit: small, web: answer(1000) })
  assert.deepEqual([large.got.length, large.failed.length, large.rest], [2, 0, 3])
  assert.deepEqual((await run(web(1), { limit: small, web: answer(1001) })).got, [])
  const hangs = (_, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason)))
  const slow = await run(web(3), { limit: { ...small, eachMs: 20, allMs: 5000 }, web: hangs })
  assert.deepEqual([slow.got, slow.failed.length], [[], 3])
  const at = Date.now()
  const all = await run(web(5), { limit: { ...small, eachMs: 5000, allMs: 30 }, web: hangs })
  assert.deepEqual([all.failed.length, all.later, Date.now() - at < 2000], [5, true, true])
})

test('the daemon’s limit for a minute stops the others, and says that later may do', async () => {
  const r = await run(web(9), { limit: { ...LIMIT, atOnce: 1 }, web: async (url) => (url.endsWith('/0') ? { status: 200, bytes: png() } : Promise.reject(Object.assign(new Error('x'), { code: 'limited', reason: 'rate' }))) })
  assert.deepEqual([r.got.length, r.failed.length, r.asked.length, r.later], [1, 8, 2, true])
})
