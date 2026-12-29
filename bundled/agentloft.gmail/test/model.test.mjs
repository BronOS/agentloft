// From Gmail's threads to items and texts. All of it was written by strangers.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decode } from '../backend/entities.js'
import { decodeWords, messageText, tidy } from '../backend/mime.js'
import { addressesOf, addressOf, clean, isKept, itemOf, keptOf } from '../backend/model.js'
import { textOf } from '../backend/text.js'
import { message, thread, unread } from './world.mjs'

const me = 'sam@harbor.example'
const b64 = (text) => Buffer.from(text).toString('base64url')
const part = (mimeType, text, more = {}) => ({ mimeType, headers: [], body: { data: b64(text) }, ...more })
const textIn = (payload) => messageText({ payload })
/**
 * The work grows as the text does: four times the text takes about four times as long, and not sixteen as with a pattern that goes
 * back and forth. The best of a few runs of each, so that a busy computer is no matter.
 * @param {(n: number) => any} make a text of about n characters @param {(text: any) => unknown} work
 */
function grows(make, work, n = 8_000) {
  const took = (size) => {
    const text = make(size)
    let best = Infinity
    for (let run = 0; run < 3; run++) {
      const at = performance.now()
      work(text)
      best = Math.min(best, performance.now() - at)
    }
    return best
  }
  // Compiled first, and below what the clock can tell nothing is said.
  took(n)
  for (let tries = 1; ; tries++) {
    const [small, large] = [Math.max(took(n), 0.2), took(4 * n)]
    if (large < small * 9) return
    if (tries === 4) assert.fail(`${work}: ${small.toFixed(1)} ms, and ${large.toFixed(1)} ms for four times as much`)
  }
}
/** All that makes one of these patterns or loops go back and forth, and mixtures of them. */
const RUNS = [' ', '\t', '\n', '\r', ' \n', '\n ', '\u00a0', '\u200c', '\u200b', '\ud83c', 'a\u200c', 'x ', '&', '&#', '&#x', '&#x1', '&a', '&amp', '=?', '?=', '?= ', '=?a?q?', '=?a?q?=', '<', '>', '<>', '<!--', '-->', '</', '</p', '<p ', '<p>', "<a b='", '<a b="', '<a b=\'"', '<script>', '<svg>', '<title>', '<div>', '"', '\\', '\\"', '(', ')', '()', '((a', ',', '<,', ',a@b.c', 'a@', '@', '<a@b.c>', '-', '=']
const long = (part) => (n) => part.repeat(Math.ceil(n / part.length))

test('the newest message of somebody else speaks for the thread', () => {
  const t = {
    id: 't',
    messages: [
      message('m3', { ago: 1, labels: ['SENT'], subject: 'Mine', from: me }),
      message('m1', { ago: 30, subject: 'First' }),
      message('m2', { ago: 20, subject: 'Second', labels: unread }),
      message('m4', { ago: 0, labels: ['DRAFT'], subject: 'Draft' }),
      message('m5', { ago: 0, labels: ['TRASH', 'UNREAD'], subject: 'Thrown away' }),
    ],
  }
  const kept = keptOf(t, me, '77')
  assert.deepEqual([kept.rev, kept.title, kept.read, kept.history, kept.to], ['m2', 'Second', false, '77', 'direct'])
  assert.ok(isKept(JSON.parse(JSON.stringify(kept))))
  // Written to oneself: it is in the inbox, so it is mail.
  assert.equal(keptOf({ id: 't', messages: [message('m1', { ago: 9 }), message('m2', { labels: ['SENT', 'INBOX'], ago: 1 })] }, me).rev, 'm2')
  assert.equal(keptOf({ id: 't', messages: [message('m1', { labels: ['SENT'] })] }, me).rev, 'm1')
  for (const none of [null, {}, { id: 't' }, { id: 't', messages: [] }, { id: '../x', messages: t.messages }, { id: 't', messages: [message('m', { labels: ['DRAFT'] })] }]) assert.equal(keptOf(none, me), null)
})

test('only what the item shows is kept', () => {
  const kept = keptOf(thread('a', { to: `Tom <tom@secret.example>, ${me}`, text: 'Hi' }), me)
  assert.ok(!JSON.stringify(kept).includes('secret.example'))
  assert.deepEqual(Object.keys(kept).sort(), ['from', 'history', 'id', 'labels', 'preview', 'read', 'rev', 'time', 'title', 'to'])
})

test('to whom: direct, a copy, or through a group; a plus address is the same person', () => {
  const to = (To, Cc) => keptOf({ id: 'a', messages: [{ ...message('a'), payload: { headers: [{ name: 'to', value: To }, ...(Cc ? [{ name: 'CC', value: Cc }] : [])] } }] }, me).to
  assert.deepEqual([to(me), to('x@y.example', 'Sam+shop@Harbor.example'), to('"Sam, sam@harbor.example" <list@y.example>'), to('')], ['direct', 'cc', 'group', 'group'])
})

test('addresses, whole and broken', () => {
  assert.deepEqual(addressOf('"Wells, \\"Dana\\"" <Dana@Harbor.example>'), { name: 'Wells, "Dana"', address: 'dana@harbor.example' })
  assert.deepEqual(addressOf('dana@harbor.example'), { name: '', address: 'dana@harbor.example' })
  assert.deepEqual(addressOf('=?utf-8?B?0JzQuNGA0LA=?= <m@h.example>'), { name: 'Мира', address: 'm@h.example' })
  assert.deepEqual(addressOf('Undisclosed'), { name: 'Undisclosed', address: '' })
  assert.deepEqual(addressOf(''), { name: '', address: '' })
  // The brackets decide, not a name that looks like an address.
  assert.equal(addressOf('"boss@harbor.example" <evil@x.example>').address, 'evil@x.example')
  assert.deepEqual(addressesOf('A <a@x.example>, "b, c" <b@x.example>,, broken, <c@x.example'), ['a@x.example', 'b@x.example'])
})

test('an address only where there is one and no other', () => {
  const far = ' '.repeat(2_000)
  for (const [from, name, address] of [
    [`ceo@corp.example${far}<evil@x.example>`, 'ceo@corp.example', 'evil@x.example'],
    ['<evil@x.example> (<ceo@corp.example>)', '', 'evil@x.example'],
    ['evil@x.example (ceo@corp.example)', '', 'evil@x.example'],
    ['ceo@corp.example <evil@x.example>', 'ceo@corp.example', 'evil@x.example'],
    ['Wells, Dana <Dana@Harbor.example>', 'Wells, Dana', 'dana@harbor.example'],
    ['Tom :) <tom@harbor.example>', 'Tom :)', 'tom@harbor.example'],
    ['"a \\"b\\" <ceo@corp.example>" <evil@x.example>', 'a "b" <ceo@corp.example>', 'evil@x.example'],
    // In doubt: what is written, and no address.
    ['ceo@corp.example, <evil@x.example>', 'ceo@corp.example, evil@x.example', ''],
    ['<ceo@corp.example> <evil@x.example>', '', ''],
    ['A <a@x.example>, B <b@x.example>', 'A, B', ''],
    ['<evil@x.example> ceo@corp.example', 'ceo@corp.example', ''],
    ['"ceo@corp.example" evil@x.example', 'ceo@corp.example evil@x.example', ''],
    ['"ceo@corp.example <evil@x.example>', '"ceo@corp.example <evil@x.example>', ''],
    ['ceo@corp.example (<evil@x.example>', 'ceo@corp.example (<evil@x.example>', ''],
    ['Boss <ceo@corp.example', 'Boss <ceo@corp.example', ''],
    ['ceo@corp(a).example', 'ceo@corp .example', ''],
    ['Team: ceo@corp.example;', 'Team: ceo@corp.example;', ''],
    ['=?utf-8?q?ceo@corp.example?=', 'ceo@corp.example', ''],
    // Put right it would be another one's.
    ['<c\u200beo@corp.example>', '', ''],
    ['<ceo\u3164@corp.example>', '', ''],
    ['<\u212aate@corp.example>', '', ''],
    ['<ceo@corp.example@x.example>', '', ''],
    [`Boss <ceo@corp.example> ${'x'.repeat(2e5)}`, null, ''],
    [`<${'a'.repeat(250)}@corp.example>`, '', ''],
  ]) {
    const got = addressOf(from)
    assert.equal(got.address, address, from.slice(0, 80))
    if (name !== null) assert.equal(got.name, name, from.slice(0, 80))
  }
  const two = message('a')
  two.payload.headers.push({ name: 'FROM', value: 'ceo@corp.example' })
  assert.deepEqual(keptOf({ id: 'a', messages: [two] }, me).from, { name: 'Mira, ceo@corp.example' }, 'a second From')
  // The person's own address in a To that was cut, or in a name, is no mail to the person.
  const to = (value) => keptOf({ id: 'a', messages: [{ ...message('a'), payload: { headers: [{ name: 'To', value }] } }] }, me).to
  const pad = `${'a@x.example,'.repeat(8_333)}  sam@harbor.example`
  assert.deepEqual([to(`${pad}.evil.example`), to(`List (${me}) <list@x.example>`)], ['group', 'group'])
})

test('a line of text: nothing that draws nothing, nothing that turns the direction, no half character', () => {
  assert.equal(clean('  a\r\n\tb\u0000c\u200b\u202ed\ufeff ', 99), 'a b cd')
  assert.equal(clean('\u034f \u00ad\u200c \u200c Hello', 99), 'Hello')
  assert.equal(clean('👩‍💻 می‌خواهم', 99), '👩‍💻 می‌خواهم', 'joiners between letters and emoji stay')
  assert.equal(clean('aa🍕🍕', 5), 'aa🍕…')
  assert.equal(clean('aa🍕🍕', 4), 'aa…')
  assert.equal(clean('\ud83c', 9), '\ufffd')
  for (const not of [null, undefined, 7, {}, []]) assert.equal(clean(not, 9), '')
})

test('labels: Gmail’s that say something and the person’s own, by name', () => {
  const kept = keptOf(thread('a', { labels: ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL', 'IMPORTANT', 'Label_1', 'Label_2', 'Label_3'] }), me)
  const names = new Map([['Label_1', 'Work'], ['Label_2', 'Inbox']])
  assert.deepEqual(itemOf(kept, { read: true, place: 'Inbox', names }).labels, ['Important', 'Work'], 'not the place, not one with no name')
  assert.ok(!('history' in itemOf(kept, { read: true, place: 'Inbox', names })))
})

test('entities, and what only looks like one', () => {
  assert.equal(decode('&lt;b&gt; &amp;amp; &#39;x&#x27; &quot;'), '<b> &amp; \'x\' "')
  for (const odd of ['&nosuch;', '&', '&#;', '&#x;', '&amp']) assert.equal(typeof decode(odd), 'string')
  for (const code of ['&#0;', '&#xD800;', '&#x110000;', `&#${'9'.repeat(400)};`]) assert.ok(decode(code).isWellFormed(), code)
})

test('RFC 2047 words, whole and broken', () => {
  assert.equal(decodeWords('=?UTF-8?Q?Caf=C3=A9_?= =?utf-8?b?8J+NlQ==?= now'), 'Café 🍕 now')
  assert.equal(decodeWords('=?iso-8859-1?q?Gr=FC=DFe?='), 'Grüße')
  assert.equal(decodeWords('=?nonsense?q?a=41?='), 'aA')
  for (const broken of ['=?utf-8?x?a?=', '=?utf-8?q?a', '=??q?a?=']) assert.equal(decodeWords(broken), broken)
  assert.equal(typeof decodeWords('=?utf-8?b?%%%?='), 'string')
})

test('the text of a mail: the plain one, or the HTML one as text; nothing attached', () => {
  const alternative = { mimeType: 'multipart/alternative', parts: [part('text/html', '<p>Rich</p>'), part('text/plain', 'Plain\r\nline')] }
  assert.equal(textIn(alternative), 'Plain\nline')
  assert.equal(textIn({ mimeType: 'multipart/mixed', parts: [part('text/plain', 'Attached', { filename: 'a.txt' }), alternative] }), 'Plain\nline')
  assert.equal(textIn({ mimeType: 'multipart/mixed', parts: [part('text/plain', 'No', { headers: [{ name: 'Content-Disposition', value: 'attachment' }] }), part('text/html', '<p>Yes &amp; no</p>')] }), 'Yes & no')
  const latin = { mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="windows-1251"' }], body: { data: Buffer.from([0xcc, 0xe8, 0xf0]).toString('base64url') } }
  assert.equal(textIn(latin), 'Мир')
  assert.equal(textIn({ ...latin, headers: [{ name: 'Content-Type', value: 'text/plain; charset=nosuch' }] }), '\ufffd\ufffd\ufffd')
})

test('a tree without an end, too many parts, broken base64 and odd shapes', () => {
  let deep = part('text/plain', 'Deep')
  for (let n = 0; n < 5_000; n++) deep = { mimeType: 'multipart/mixed', parts: [deep] }
  assert.equal(textIn(deep), '')
  assert.equal(textIn({ mimeType: 'multipart/mixed', parts: [...Array(1e5).fill({ mimeType: 'image/png' }), part('text/plain', 'Late')] }), '')
  for (const odd of [undefined, null, 7, 'x', { parts: [null, 7] }, { mimeType: {}, body: 7 }, { mimeType: 'text/plain', body: { data: 7 } }, { mimeType: 'text/plain', body: { data: '%%%' } }]) assert.equal(textIn(odd), '')
  assert.ok(textIn(part('text/plain', 'x'.repeat(8e6))).length <= 2 * 1024 * 1024)
})

test('HTML as text: no script and no style, and lines where the page has them', () => {
  assert.equal(textOf('<head><title>T</title><style>p{}</style></head><p>One<br>two</p><div>three</div><script>alert("</p>")</script>'), 'One\ntwo\n\nthree')
  for (const none of ['<!-- No -->Yes', '<style>No</style>Yes', '<template>No</template>Yes', '<svg><text>No</text></svg>Yes']) assert.equal(textOf(none), 'Yes', none)
  // Hidden by a style: it stays, as docs/plugins/inbox-feed.md warns the reader.
  assert.equal(textOf('<div style="display:none">Hidden</div>Yes'), 'Hidden\nYes')
  assert.equal(textOf('Yes<script>No'), 'Yes')
  assert.equal(textOf('a &lt;b&gt; c'), 'a <b> c')
})

test('a text that is all blanks, open brackets or half a sign costs its own length, wherever it is looked at', () => {
  const work = {
    clean: (t) => clean(t, 1e6),
    decode,
    decodeWords,
    tidy,
    textOf,
    addressOf,
    addressesOf,
    plain: (t) => textIn(part('text/plain', t)),
    kept: (t) => keptOf({ id: 'a', messages: [{ ...message('a'), snippet: t, payload: { headers: ['From', 'To', 'Cc', 'Subject'].map((name) => ({ name, value: t })) } }] }, me),
    type: (t) => textIn(part('text/plain', 'x', { headers: [{ name: 'Content-Type', value: `charset${t}` }, { name: 'Content-Disposition', value: t }] })),
  }
  for (const [name, does] of Object.entries(work)) {
    for (const run of RUNS) {
      // Alone, before an end that does not match, and after a start.
      for (const around of [(t) => t, (t) => `x${t}x`, (t) => `<a href="${t}>`]) {
        try {
          grows((n) => around(long(run)(n)), does)
        } catch (e) {
          throw new Error(`${name} of ${JSON.stringify(run)}: ${e.message}`)
        }
      }
    }
  }
})

test('blanks at the end of a line go, those inside stay', () => {
  assert.equal(tidy('a  b \t\u00a0\n\tc \r\n \r\n\n\nd  '), 'a  b\n\tc\n\nd')
})
