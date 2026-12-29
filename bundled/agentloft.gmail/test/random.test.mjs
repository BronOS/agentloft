// Everything at once, in an order nobody thought of: mail comes, is read elsewhere, marked here, archived; answers are late, old,
// broken or missing; the plugin stops or crashes, and From changes. Then all is quiet, and the list has to be the mailbox's.
//
// A failure names its seed. That one alone: `SEED=17 node --test test/random.test.mjs`; many others: `SEEDS=1000-2000`.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { json, Mailbox, no } from '../../../testkit/google/mailbox.js'
import { message, MINUTE, START, world } from './world.mjs'

const [first, last = first] = (process.env.SEED ?? process.env.SEEDS ?? '1-40').split('-').map(Number)
const SECOND = 1_000
const HOUR = 60 * MINUTE

/** Numbers from 0 to 1, the same ones for the same seed (mulberry32). */
function numbers(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

async function run(seed) {
  const random = numbers(seed)
  const pick = (list) => list[Math.floor(random() * list.length)]
  const chance = (p) => random() < p
  const mailbox = new Mailbox().label({ id: 'Label_1', name: 'Work' })
  const all = new Set()
  let count = 0
  let w
  const put = (id, messages) => (all.add(id), mailbox.put({ id, messages }))
  const mail = (labels) => {
    const id = `m${++count}`
    // Each later than the one before.
    return message(id, { labels, internalDate: String((w ? w.clock.wall : START) - 10 * MINUTE + count) })
  }
  const inbox = () => ['INBOX', ...(chance(0.6) ? ['UNREAD'] : []), ...(chance(0.3) ? ['CATEGORY_UPDATES'] : []), ...(chance(0.3) ? ['Label_1'] : [])]
  const some = () => pick([...all])
  const relabel = (id, change) => put(id, mailbox.thread(id).messages.map((m) => ({ ...m, labelIds: change(m.labelIds) })))

  const happens = {
    mail: () => put(`t${count}`, [mail(inbox())]),
    more: () => {
      const id = some()
      put(id, [...mailbox.thread(id).messages, mail(inbox())])
    },
    answered: () => {
      const id = some()
      put(id, [...mailbox.thread(id).messages, mail(['SENT'])])
    },
    draft: () => {
      const id = some()
      put(id, [...mailbox.thread(id).messages, mail(['DRAFT'])])
    },
    elsewhere: () => mailbox.mark(some(), chance(0.5)),
    archived: () => relabel(some(), (l) => l.filter((x) => x !== 'INBOX')),
    back: () => relabel(some(), (l) => (l.includes('SENT') || l.includes('DRAFT') ? l : [...new Set([...l, 'INBOX'])])),
    gone: () => {
      if (all.size < 4) return
      const id = some()
      all.delete(id)
      mailbox.remove(id)
    },
    marked: () => void w.source.setRead({ ids: [...new Set([some(), some()])], read: chance(0.5) }),
    markedAndMail: async () => {
      const id = some()
      void w.source.setRead({ ids: [id], read: true })
      await w.pass(random() * 5 * SECOND)
      put(id, [...mailbox.thread(id).messages, mail(['INBOX', 'UNREAD'])])
    },
    text: () => {
      const item = pick([...w.reader.items.values()])
      if (item) w.source.content(item).catch(() => {})
    },
    forgotten: () => mailbox.forgetHistory(),
    from: () => w.set({ from: pick(['inbox', 'primary', 'label']), label: pick(['Work', 'work', 'Work', 'Wrok']) }),
    again: () => w.source.again(),
    checked: () => void w.r.account.check(),
    restart: async () => {
      const stop = chance(0.5)
      await w.settle()
      const next = await w.again({ stop })
      w.before = async () => {
        throw new TypeError('stopped')
      }
      w = next
      play()
      await w.begin()
    },
  }

  /** How often an answer is not as it should be, and what then. */
  let trouble = 0
  let held = 0
  const olds = []
  const wrong = {
    old: ({ url, init, name }) => (name === 'modify' ? undefined : pick(olds).answer(url, init)),
    missing: () => no(404, 'notFound'),
    fault: () => no(pick([500, 502, 503]), 'backendError'),
    bad: () => pick([() => no(400, 'failedPrecondition'), () => new Response('{"id":'), () => json(200, {}), () => json(200, null), () => json(200, [])])(),
    down: () => {
      throw new TypeError('down')
    },
    busy: () => no(pick([429, 403]), 'rateLimitExceeded'),
    wait: () => no(429, 'rateLimitExceeded', { 'retry-after': pick(['20', '200']) }),
  }
  const late = async () => {
    if (chance(trouble)) await new Promise((go) => w.clock.after(random() * 40 * SECOND, go))
  }
  function play() {
    held = 0
    w.before = async (call) => {
      await late()
      // A list or a profile that is no such thing is as if there were none, and is not what is tried here.
      if (chance(trouble)) return wrong[pick(['old', 'old', 'missing', 'fault', 'fault', 'bad', 'down', ...(chance(0.2) ? ['busy', 'wait'] : [])])](call)
    }
    w.after = async (call) => {
      await late()
      // Taken, and nobody hears of it.
      if (call.name === 'modify' && chance(trouble)) throw new TypeError('down')
      const seconds = Number(call.answer.headers.get('retry-after'))
      if (!call.init.signal?.aborted) held = Math.max(held, w.clock.run + seconds * SECOND)
    }
  }

  for (let n = 0; n < 12; n++) happens.mail()
  olds.push(mailbox.copy())
  w = world({ mailbox, values: { minutes: pick([1, 2, 15]) } })
  play()
  await w.begin()
  const names = Object.keys(happens).flatMap((name) => Array(['mail', 'more', 'elsewhere', 'marked', 'markedAndMail'].includes(name) ? 4 : 1).fill(name))
  for (let step = 0; step < 60; step++) {
    if (step % 10 === 0) trouble = pick([0, 0.05, 0.2, 0.5])
    await happens[pick(names)]()
    olds.push(mailbox.copy())
    if (olds.length > 4) olds.shift()
    await w.pass(random() ** 3 * 4 * MINUTE)
    const { state, until } = w.source.snapshot({}).state
    if (w.clock.run < held) assert.ok(state === 'error' && Date.parse(until) >= w.clock.wall, 'held back, and not said')
  }

  trouble = 0
  w.set({ from: pick(['inbox', 'primary', 'label']), label: 'Work' })
  /** What Gmail shows, said here once more in the simplest way. */
  const truth = () => {
    const { from } = w.values
    const has = (m, l) => m.labelIds.includes(l)
    const taken = (m) => (from === 'label' ? has(m, 'Label_1') : has(m, 'INBOX') && !(from === 'primary' && has(m, 'CATEGORY_UPDATES')))
    return [...all].map((id) => mailbox.thread(id)).filter((t) => t.messages.some(taken)).map((t) => {
      const messages = t.messages.filter((m) => !has(m, 'DRAFT'))
      const lead = messages.findLast((m) => !has(m, 'SENT'))
      return { id: t.id, rev: lead.id, title: `Subject ${lead.id}`, read: !messages.some((m) => has(m, 'UNREAD')), to: 'direct', place: from === 'label' ? 'Work' : 'Inbox' }
    }).sort((a, b) => (a.id < b.id ? -1 : 1))
  }
  const here = () => [...w.reader.items.values()].map(({ id, rev, title, read, to, place }) => ({ id, rev, title, read, to, place })).sort((a, b) => (a.id < b.id ? -1 : 1))
  // As long as Gmail asked to wait or a failure still lasts, then the longest wait of a thread in doubt.
  const { until } = w.source.snapshot({}).state
  if (until) await w.pass(Math.max(Date.parse(until) - w.clock.wall, 0) + SECOND)
  let minutes = 0
  const right = () => w.source.snapshot({}).state.state === 'ok' && JSON.stringify(here()) === JSON.stringify(truth())
  // A look that an answer still holds up counts too.
  while (!right() && minutes < 31) await w.pass(MINUTE), minutes++
  assert.deepEqual(here(), truth())
  assert.deepEqual([w.reader.broken, w.reader.bad, w.source.snapshot({}).state.state], [[], 0, 'ok'])
  // Quiet: the regular looks, and a list now and then.
  await w.pass(MINUTE * 35)
  const asked = w.asked.length
  await w.pass(HOUR)
  assert.deepEqual(here(), truth())
  assert.ok(w.asked.length - asked <= 60 / w.values.minutes + 15, `${w.asked.length - asked} calls in a quiet hour`)
  return minutes
}

test(`random orders, seeds ${first} to ${last}`, { timeout: 600_000 }, async () => {
  let most = 0
  for (let seed = first; seed <= last; seed++) {
    try {
      most = Math.max(most, await run(seed))
    } catch (e) {
      throw new Error(`seed ${seed}`, { cause: e })
    }
  }
  if (process.env.SEEDS) console.log(`right after ${most} quiet minutes at most`)
})
