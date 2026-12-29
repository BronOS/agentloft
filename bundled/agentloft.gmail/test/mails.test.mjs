// What is open: how often Gmail is asked, what a page is told when the thread changes, goes or cannot be read, and whose it is.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Mailbox, no } from '../../../testkit/google/mailbox.js'
import { gate, message, MINUTE, thread, unread, world } from './world.mjs'

/** One point, white. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const limit = { timeout: 60_000 }
const box = (...threads) => {
  const m = new Mailbox()
  for (const t of threads) m.put(t)
  return m
}
/** One conversation in the list, read and at rest. */
async function opened(o = {}, ...more) {
  const w = world({ mailbox: box(thread('a', { labels: unread, ...o }), ...more) })
  await w.begin()
  await w.calm()
  w.asked.length = 0
  return w
}
const ids = (head) => head.messages.map((m) => m.id)
const html = (id, text, o) => {
  const m = message(id, o)
  return { ...m, payload: { ...m.payload, mimeType: 'text/html', body: { size: text.length, data: Buffer.from(text).toString('base64url') } } }
}

test('a thread is read once, however often it is opened and in however many windows', limit, async () => {
  const w = await opened({ snippet: 'Text' })
  w.mails.open('a', false)
  const one = w.page('a')
  assert.deepEqual([one.first.state, one.first.notice], ['loading', null])
  await w.settle()
  assert.deepEqual([one.head().state, one.head().title, ids(one.head())], ['ready', 'Subject a', ['a']])
  const two = w.page('a')
  assert.equal(two.first.state, 'ready')
  assert.equal(w.mails.body('a', 'a').tree[0].t, 'p')
  await w.mails.text('a')
  await w.pass(30 * MINUTE)
  assert.equal(w.count('whole'), 1, 'and looks that find nothing new do not read it again')
  // Closed, and opened again soon after; and long after.
  w.mails.pagesAre([])
  await w.pass(5 * MINUTE)
  assert.equal(w.page('a').first.state, 'ready')
  w.mails.pagesAre([])
  await w.pass(25 * MINUTE)
  assert.equal(w.mails.holds('a'), false, 'its text is let go')
  assert.equal(w.page('a').first.state, 'loading')
  await w.settle()
  assert.equal(w.count('whole'), 2)
  assert.ok(!JSON.stringify([...w.store.data.values()]).includes('Text of a'), 'nothing of it is kept')
})

test('a new message comes to the open page by itself; a mark alone costs nothing', limit, async () => {
  const w = await opened()
  const page = w.page('a')
  await w.settle()
  w.mailbox.put({ id: 'a', messages: [message('a', { labels: unread }), message('a2', { ago: 0, labels: unread })] })
  await w.pass(3 * MINUTE)
  assert.deepEqual([ids(page.head()), page.head().state, w.count('whole')], [['a', 'a2'], 'ready', 2])
  assert.ok(page.told.every((m) => !m.head || m.head.state === 'ready' || m.head.state === 'loading'))
  const n = page.told.filter((m) => m.head?.state === 'loading').length
  assert.ok(n <= 1, 'what is shown stays while it is read again')
  const at = w.count('whole')
  w.mailbox.answer(`https://gmail.googleapis.com/gmail/v1/users/me/threads/a/modify`, { method: 'POST', headers: {}, body: '{"removeLabelIds":["UNREAD"]}' })
  await w.pass(3 * MINUTE)
  assert.deepEqual([w.count('whole'), w.labels.get(page.placement)], [at, { read: true, busy: false, off: false }])
})

test('Mark read is Gmail’s answer: the page says what it refused, and changes nothing', limit, async () => {
  const w = await opened()
  const page = w.page('a')
  await w.settle()
  assert.deepEqual(w.labels.get(page.placement), { read: false, busy: false, off: false })
  assert.equal(await w.mails.mark('a'), true)
  assert.deepEqual([w.labels.get(page.placement), w.item('a').read], [{ read: true, busy: false, off: false }, true])
  assert.equal(await w.mails.mark('a'), false, 'and back')
  await w.settle()
  w.before = async ({ name }) => (name === 'modify' ? no(403, 'insufficientPermissions') : undefined)
  assert.equal(await w.mails.mark('a'), null)
  await w.settle()
  assert.equal(page.head().notice.title, 'It is not marked read in Gmail')
  assert.ok(page.head().notice.text)
  assert.deepEqual([w.labels.get(page.placement).read, page.head().state], [false, 'ready'])
  assert.equal(await w.mails.mark('nothing'), null)
})

test('one that left the list is still open, and can still be marked', limit, async () => {
  const w = await opened()
  const page = w.page('a')
  await w.settle()
  w.mailbox.put(thread('a', { labels: ['UNREAD'] }))
  await w.pass(3 * MINUTE)
  assert.equal(w.item('a'), undefined)
  assert.deepEqual([page.head().state, page.head().notice], ['ready', null], 'archived is not gone')
  assert.equal(await w.mails.mark('a'), true)
  assert.equal(w.count('modify'), 1)
})

test('gone: said, with what was read; and found gone when it is opened', limit, async () => {
  const w = await opened({}, thread('b'))
  const page = w.page('a')
  await w.settle()
  w.mailbox.remove('a')
  await w.pass(3 * MINUTE)
  assert.deepEqual([page.head().state, page.head().notice.why, ids(page.head())], ['ready', 'gone', ['a']])
  assert.match(page.head().notice.text, /when it was last read/)
  w.mailbox.remove('b')
  const late = w.page('b')
  await w.settle()
  assert.deepEqual([late.head().state, late.head().notice.why, late.head().messages], ['none', 'gone', []])
  await assert.rejects(w.mails.text('b'), /no longer in Gmail/)
})

test('signed out, or another account since: nothing of it is shown, sent or marked any more', limit, async () => {
  const w = await opened()
  const page = w.page('a')
  await w.settle()
  await w.r.account.signOut()
  await w.settle()
  assert.deepEqual([page.head().state, page.head().notice.why, page.head().messages, page.head().title], ['none', 'signedOut', [], undefined])
  assert.equal(w.mails.body('a', 'a'), null)
  assert.equal(w.mails.holds('a'), false)
  assert.deepEqual([w.labels.get(page.placement).off, await w.mails.mark('a'), w.count('modify')], [true, null, 0])
  await assert.rejects(w.mails.text('a'), /signed out/)
  w.r.gmail = async () => ({ emailAddress: 'mira@harbor.example' })
  await w.r.signIn({ grant: 'G-9' })
  assert.equal(page.head().notice.why, 'other')
  assert.equal(w.mails.body('a', 'a'), null)
})

test('an answer on its way when the account goes is dropped', limit, async () => {
  const w = await opened()
  const slow = gate()
  w.after = ({ name }) => (name === 'whole' ? slow : undefined)
  const page = w.page('a')
  await w.settle()
  await w.r.account.signOut()
  slow.open()
  await w.settle()
  assert.deepEqual([page.head().state, w.mails.body('a', 'a')], ['none', null])
})

test('it cannot be read just now: why, a try by hand, and one by itself', limit, async () => {
  const w = await opened()
  let on = true
  w.before = async ({ name }) => {
    if (on && name === 'whole') throw new TypeError('no net')
  }
  const page = w.page('a')
  await w.pass(MINUTE)
  assert.deepEqual([page.head().state, page.head().notice.title, page.head().notice.again], ['none', 'Gmail cannot be reached', true])
  assert.ok(w.count('whole') < 6)
  on = false
  w.mails.again('a')
  w.mails.again('a')
  await w.pass(MINUTE)
  assert.deepEqual([page.head().state, page.head().notice], ['ready', null])
})

test('pictures: none on the web before the press, then for that message alone; its own when it is unfolded', limit, async () => {
  const img = (n) => `<p>x</p><img src="https://x.org/${n}.png"><img src="data:image/png;base64,${PNG}">`
  const w = await opened({}, { id: 'b', messages: [html('b1', img(1), { ago: 9 }), html('b2', img(2), { ago: 5 })] })
  const page = w.page('b')
  await w.settle()
  w.mails.body('b', 'b1')
  w.mails.body('b', 'b2')
  await w.mails.text('b')
  await w.settle()
  assert.deepEqual([w.fetched, page.head().messages.map((m) => m.web.left)], [[], [1, 1]])
  await w.mails.own('b', 'b2')
  await w.mails.own('b', 'b2')
  assert.deepEqual([w.fetched, page.told.filter((m) => m.picture).map((m) => m.picture.message)], [[], ['b2']])
  await w.mails.show('b', 'b2')
  assert.deepEqual(w.fetched, ['https://x.org/2.png'])
  assert.deepEqual(page.head().messages.map((m) => [m.web.left, m.web.failed, m.web.busy]), [[1, 0, false], [1, 1, false]])
  w.web = async () => ({ status: 200, bytes: new Uint8Array(Buffer.from(PNG, 'base64')) })
  await w.mails.show('b', 'b2')
  assert.deepEqual([w.fetched.length, page.head().messages[1].web], [2, { left: 0, busy: false, failed: 0, later: false, rest: 0 }])
  // Another window has them at once, and so has this one when it is loaded anew.
  assert.deepEqual(Object.keys(w.mails.body('b', 'b2').got).length, 2)
  // agentloft lets go of them after an hour. Whoever sent them would learn of each time, so they wait for a press again.
  await w.pass(55 * MINUTE)
  const late = w.page('b')
  for (const id of ['b1', 'b2']) assert.deepEqual(w.mails.body('b', id).got, {})
  await w.settle()
  assert.deepEqual([w.fetched.length, late.head().messages.map((m) => [m.web.left, m.web.failed])], [2, [[1, 0], [1, 0]]])
  await w.mails.show('b', 'b2')
  assert.deepEqual(w.fetched.slice(2), ['https://x.org/2.png'])
})

test('more pictures than are shown at a time wait for the next press, and those that failed come last', limit, async () => {
  const w = await opened({}, { id: 'b', messages: [html('b1', Array.from({ length: 60 }, (_, i) => `<img src="https://x.org/${i}.png">`).join(''), { ago: 1 })] })
  const page = w.page('b')
  await w.settle()
  w.web = async (url) => ({ status: /\/[0-4]\.png/.test(url) ? 404 : 200, bytes: new Uint8Array(Buffer.from(PNG, 'base64')) })
  await w.mails.show('b', 'b1')
  assert.deepEqual(page.head().messages[0].web, { left: 15, busy: false, failed: 5, later: false, rest: 10 })
  w.fetched.length = 0
  await w.mails.show('b', 'b1')
  assert.deepEqual([w.fetched.slice(0, 10).every((u) => /5\d\.png/.test(u)), page.head().messages[0].web.left], [true, 5])
})

test('a long thread with many files still fits the one message its page gets', limit, async () => {
  const name = '\u6f22'.repeat(195)
  const files = Array.from({ length: 300 }, (_, i) => ({ mimeType: 'application/x-any', filename: `${name}${i}`, headers: [], body: { size: 1, attachmentId: 'x' } }))
  const w = await opened({}, {
    id: 'b',
    messages: Array.from({ length: 100 }, (_, i) => {
      const m = message(`b${i}`, { ago: 200 - i, from: `${name} <${'a'.repeat(240)}@b.example>` })
      return { ...m, payload: { ...m.payload, mimeType: 'multipart/mixed', parts: files } }
    }),
  })
  const page = w.page('b')
  await w.settle()
  const size = (x) => Buffer.byteLength(JSON.stringify(x))
  assert.equal(page.head().messages.length, 100)
  assert.ok(size(page.head()) < 1_000_000, String(size(page.head())))
  const body = w.mails.body('b', 'b99')
  assert.deepEqual([body.files.length, body.more, size(body) < 1_000_000], [100, 200, true])
})

test('a guest’s or a made-up page asks for nothing', limit, async () => {
  const w = await opened()
  assert.deepEqual([w.mails.body('zz', 'a'), w.mails.body('a', 'zz')], [null, null])
  await w.mails.show('zz', 'a')
  await w.mails.own('a', undefined)
  w.mails.again('zz')
  await w.settle()
  assert.equal(w.asked.length, 0)
})
