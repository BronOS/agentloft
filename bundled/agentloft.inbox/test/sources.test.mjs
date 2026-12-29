// Following the sources' lists: numbers, events during a read, and sources that are gone, slow or lying.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clock, fail, gate, item, Made, many, pass, settle, world } from './rig.mjs'

const reads = (m) => m.calls.filter((c) => c.method === 'snapshot' && !c.args.after).length

test('1,000 items come in five pages, and every call has a limit', async (t) => {
  clock(t)
  const m = new Made('a', many(1_000))
  const w = await world(m)
  assert.equal(w.ids().length, 1_000)
  assert.deepEqual(m.calls.map((c) => c.method), ['describe', ...Array(5).fill('snapshot')])
  assert.ok(m.calls.every((c) => c.options.timeoutMs === 10_000))
})

test('an event that comes while the list is read is not lost', async (t) => {
  clock(t)
  const m = new Made('a', many(250))
  const { promise, resolve } = gate()
  const page = m.snapshot
  // The second page is answered with what was there before the events.
  m.snapshot = async function (args) {
    const answer = page.call(this, args)
    if (args.after) await promise
    return answer
  }
  const w = await world(m)
  m.put([item('new')])
  m.drop(['i0001'])
  await settle()
  assert.equal(w.sources.get('a').known, false)
  resolve()
  await settle()
  assert.equal(w.ids().length, 250)
  assert.deepEqual([w.ids().includes('new'), w.ids().includes('i0001'), reads(m)], [true, false, 1])
})

test('a list that changes between two pages is read from its first page again', async (t) => {
  clock(t)
  const m = new Made('a', many(250))
  const page = m.snapshot
  let once = true
  m.snapshot = function (args) {
    if (args.after && once) {
      once = false
      this.drop(['i0000'], false)
    }
    return page.call(this, args)
  }
  const w = await world(m)
  assert.deepEqual([w.ids().length, w.ids().includes('i0000')], [249, false])
})

test('an old event and a copy change nothing, a gap reads the list again', async (t) => {
  clock(t)
  const m = new Made('a', [item('x')])
  m.projects = ['p', 'q']
  const w = await world(m)
  // Once for each project.
  m.put([item('y')])
  assert.deepEqual([w.ids(), reads(m)], [['x', 'y'], 1])
  m.emit('gone', { was: m.list - 1, list: m.list, ids: ['y'] })
  assert.deepEqual(w.ids(), ['x', 'y'])
  m.put([item('lost')], false)
  m.put([item('z')])
  await pass(1_500)
  assert.deepEqual([w.ids(), reads(m)], [['lost', 'x', 'y', 'z'], 2])
})

test('a source that stopped keeps its list with a problem, and is there again as soon as it says something', async (t) => {
  clock(t)
  const m = new Made('a', [item('x')])
  const w = await world(m)
  const answer = m.snapshot
  m.snapshot = () => {
    throw fail('unavailable')
  }
  m.sync()
  await pass(60_000)
  assert.deepEqual([w.ids(), w.sources.get('a').state], [['x'], { state: 'error', text: 'Made is not running.', at: null }])
  // Later each time: 1, 2, 4, 8, 16, 32 s.
  assert.ok(reads(m) < 9, `${reads(m)} reads`)
  m.snapshot = answer
  m.list += 1_000
  m.items = [item('x'), item('y')]
  m.sync()
  await pass(1_500)
  assert.deepEqual([w.ids(), w.sources.get('a').state.state], [['x', 'y'], 'ok'])
})

test('a source that never answers holds up no other', async (t) => {
  clock(t)
  const [slow, good] = [new Made('slow'), new Made('good', [item('x')])]
  slow.describe = () => new Promise(() => {})
  const w = await world(slow, good)
  assert.deepEqual([w.ids('good'), w.sources.get('slow').waiting], [['x'], true])
  good.put([item('y')])
  assert.deepEqual(w.ids('good'), ['x', 'y'])
  await pass(11_000)
  assert.deepEqual([w.sources.get('slow').waiting, w.sources.get('slow').state.text], [false, 'slow does not answer.'])
})

test('a source that is switched off goes with its items, and comes back', async (t) => {
  clock(t)
  const [a, b] = [new Made('a', [item('x')]), new Made('b', [item('y')])]
  const w = await world(a, b)
  w.on = [b]
  await pass(16_000)
  assert.deepEqual([w.ids('a'), w.ids('b')], [undefined, ['y']])
  const asked = a.calls.length
  await pass(600_000)
  assert.equal(a.calls.length, asked)
  w.on = [a, b]
  // Switched on, it says `sync`: Inbox looks at once.
  a.sync()
  await settle()
  assert.deepEqual(w.ids('a'), ['x'])
})

test('a source on in one project is not in the other; another version, and the events of a day, are left alone', async (t) => {
  clock(t)
  const [a, b, day] = [new Made('a', [item('x')]), new Made('b', [item('y')]), new Made('day', [item('z')])]
  b.projects = ['q']
  day.about = { ...day.about, gives: 'events' }
  const w = await world(a, b, day)
  assert.deepEqual([w.sources.in('p').map((s) => s.plugin), w.sources.in('q').map((s) => s.plugin)], [['a'], ['b']])
  assert.equal(reads(day), 0)
})

test('without any news the list is read again now and then', async (t) => {
  clock(t)
  const m = new Made('a', [item('x')])
  const w = await world(m)
  m.put([item('lost')], false)
  await pass(5 * 60_000 + 2_000)
  assert.deepEqual(w.ids(), ['lost', 'x'])
})

test('a lying source: what is wrong is counted or cut, and it is not asked without end', async (t) => {
  clock(t)
  const good = new Made('good', [item('x')])
  const lies = {
    items: (m) => (m.items = [null, 7, item('a b'), item('ok'), item('ok'), { ...item('n'), title: '' }]),
    // More on a page than there may be.
    page: (m) => (m.snapshot = () => ({ list: 1, items: many(300), state: null })),
    // A new list each time, or pages without end.
    list: (m) => (m.snapshot = () => ({ list: m.list++, items: [], next: 'more' })),
    next: (m) => (m.snapshot = () => ({ list: 1, items: [item(`i${m.calls.length}`)], next: 'more' })),
    nothing: (m) => (m.snapshot = () => null),
    number: (m) => (m.snapshot = () => ({ list: '1', items: [] })),
  }
  const made = Object.entries(lies).map(([name, lie]) => {
    const m = new Made(name)
    lie(m)
    return m
  })
  const w = await world(good, ...made)
  const of = (name) => w.sources.get(name)
  assert.deepEqual([w.ids('items'), of('items').bad], [['ok'], 5])
  assert.deepEqual([w.ids('page').length, of('page').bad, of('page').state.state], [200, 100, 'error'])
  assert.deepEqual([w.ids('next').length, of('list').known, of('nothing').known, of('number').known], [5, false, false, false])
  assert.equal(of('nothing').state.text, 'Made gave no list that can be read.')
  assert.equal(made[2].calls.length, 21)

  // Events that are none, too large ones, and one `sync` after the other.
  const m = made[0]
  for (const data of [null, 7, {}, { was: 'x', list: 'y', items: [] }, { was: m.list, list: m.list + 1, items: many(101) }, { was: m.list, list: m.list + 1 }]) m.emit('items', data)
  m.emit('delete', { was: m.list, list: m.list + 1, ids: ['ok'] })
  assert.deepEqual(w.ids('items'), ['ok'])
  const before = reads(m)
  for (let n = 0; n < 600; n++) {
    m.sync()
    await pass(100)
  }
  assert.ok(reads(m) - before < 20, `${reads(m) - before} reads in a minute`)
  assert.deepEqual(w.ids('good'), ['x'])
})

test('more than 1,000 by events: the oldest go', async (t) => {
  clock(t)
  const m = new Made('a', many(1_000))
  const w = await world(m)
  m.put([item('new', { time: '2026-12-28T11:00:00.000Z' })])
  assert.deepEqual([w.ids().length, w.ids().includes('new')], [1_000, true])
})

test('a mark shows at once, and stays when the source took it', async (t) => {
  clock(t)
  const m = new Made('a', [item('x')])
  const { promise, resolve } = gate()
  m.setRead = () => promise
  const w = await world(m)
  const source = w.sources.get('a')
  const done = source.mark(source.item('x'), true)
  assert.equal(source.item('x').read, true)
  resolve({ done: ['x'], refused: [] })
  assert.equal(await done, null)
  // Its event is not here yet.
  assert.equal(source.item('x').read, true)
  assert.equal(m.calls.at(-1).options.timeoutMs, 60_000)
})

test('a mark that is refused, or fails, is put back with words of our own or the source’s line', async (t) => {
  clock(t)
  const m = new Made('a', [item('x')])
  const w = await world(m)
  const source = w.sources.get('a')
  const answers = [
    [() => ({ done: [], refused: [{ id: 'x', reason: 'busy', text: 'Try\nlater.' }] }), 'Try later.'],
    [() => ({ done: 'x' }), 'Made did not do it.'],
    [() => null, 'Made did not do it.'],
    [() => Promise.reject(fail('failed')), 'Made did not do it.'],
    [() => Promise.reject(fail('unavailable')), 'Made is not running.'],
    [() => new Promise(() => {}), 'Made does not answer.'],
  ]
  for (const [answer, why] of answers) {
    m.setRead = answer
    const done = source.mark(source.item('x'), true)
    assert.equal(source.item('x').read, true)
    await pass(61_000)
    assert.deepEqual([await done, source.item('x').read], [why, false])
  }
})

test('two marks in a row: the last one goes when the first is over, and refused it leaves what the first one made', async (t) => {
  clock(t)
  const m = new Made('a', [item('x')])
  const w = await world(m)
  const source = w.sources.get('a')
  const [one, two] = [gate(), gate()]
  const answers = [one.promise, two.promise]
  m.setRead = () => answers.shift()
  const first = source.mark(source.item('x'), true)
  assert.equal(await source.mark(source.item('x'), false), null)
  assert.deepEqual([source.item('x').read, answers.length], [false, 1])
  one.resolve({ done: ['x'], refused: [] })
  await settle()
  assert.deepEqual([source.item('x').read, answers.length], [false, 0])
  two.resolve({ done: [], refused: [{ id: 'x', text: 'No.' }] })
  assert.deepEqual([await first, source.item('x').read], ['No.', true])
})

test('a mark that was told to wait is not sent after the one that took it back', async (t) => {
  clock(t)
  const m = new Made('a', [item('x')])
  const w = await world(m)
  const source = w.sources.get('a')
  const [take, sent] = [m.setRead, []]
  let full = true
  m.setRead = function (args) {
    if (full) throw fail('limited', { retryMs: 10_000 })
    sent.push(args.read)
    return take.call(this, args)
  }
  const first = source.mark(source.item('x'), true)
  await pass(1_000)
  full = false
  await source.mark(source.item('x'), false)
  await pass(12_000)
  assert.deepEqual([await first, sent, m.items[0].read, source.item('x').read], [null, [false], false, false])
})

test('an answer that is older than the news about the item changes nothing', async (t) => {
  clock(t)
  const m = new Made('a', [item('x')])
  const w = await world(m)
  const source = w.sources.get('a')
  const { promise, resolve } = gate()
  m.setRead = () => promise
  const done = source.mark(source.item('x'), true)
  // Marked there, and unread again at the source itself, before the answer is here.
  m.put([item('x', { read: true })])
  m.put([item('x', { read: false })])
  resolve({ done: ['x'], refused: [] })
  assert.deepEqual([await done, source.item('x').read], [null, false])
})

test('a mark that waits is not sent once something new came in the item', async (t) => {
  clock(t)
  const m = new Made('a', [item('x')])
  const w = await world(m)
  const source = w.sources.get('a')
  let asked = 0
  m.setRead = () => {
    if (asked++ === 0) throw fail('limited', { retryMs: 5_000 })
    return { done: ['x'], refused: [] }
  }
  let done = source.mark(source.item('x'), true)
  await pass(6_000)
  assert.deepEqual([await done, asked, source.item('x').read], [null, 2, true])
  asked = 0
  done = source.mark(source.item('x'), false)
  m.put([item('x', { rev: 'x.2' })])
  assert.equal(source.item('x').read, false)
  await pass(6_000)
  assert.deepEqual([await done, asked, source.item('x').read], ['Something new came in it.', 1, false])
})

test('random changes, losses and restarts: in the end the list is the source’s', async (t) => {
  clock(t)
  // Mulberry32: the same every time.
  let seed = Number(process.env.SEED ?? 20261229)
  const random = (n) => {
    let v = (seed = (seed + 0x6d2b79f5) | 0)
    v = Math.imul(v ^ (v >>> 15), v | 1)
    v ^= v + Math.imul(v ^ (v >>> 7), v | 61)
    return ((v ^ (v >>> 14)) >>> 0) % n
  }
  for (let round = 0; round < 15; round++) {
    const m = new Made('a', many(random(450)))
    const page = m.snapshot
    m.snapshot = async function (args) {
      const answer = page.call(this, args)
      for (let n = random(8); n > 0; n--) await new Promise(setImmediate)
      if (random(12) === 0) throw fail('timeout')
      return answer
    }
    const w = await world(m)
    for (let step = 0; step < 40; step++) {
      const id = `i${String(random(500)).padStart(4, '0')}`
      const told = random(8) !== 0
      if (random(3)) m.put([item(id, { rev: `r${step}`, read: random(2) === 0 })], told)
      else m.drop([id], told)
      if (random(15) === 0) m.sync()
      if (random(3) === 0) await pass(random(2_000))
    }
    // The next event tells what was missed.
    m.put([item('last')])
    await pass(130_000)
    const byId = (a, b) => (a.id < b.id ? -1 : 1)
    assert.deepEqual(w.sources.get('a').items().sort(byId), m.items.toSorted(byId), `round ${round}`)
    w.sources.stop()
  }
})
