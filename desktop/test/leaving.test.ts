import { test } from 'node:test'
import assert from 'node:assert/strict'
import { holding, leaving, LOSE_TEXT, mayGo, mayGoForGood, portMover } from '../src/main/leaving.ts'
import { untilHeard } from '../src/preload/tell.ts'

const page = (id: number) => {
  const sent: string[] = []
  return { id, sent, dead: false, isDestroyed() { return this.dead }, send: (c: string) => void sent.push(c) }
}

test('only a page that keeps typed text holds its window, until it has saved', async () => {
  const l = leaving(1000)
  const p = page(1)
  assert.equal(l.ask(1), null, 'it never said so')
  l.keeps(p)
  let done = false
  const first = l.ask(1)!.then(() => void (done = true))
  assert.equal(l.ask(1) !== null, true)
  assert.deepEqual(p.sent, ['agentloft:leaving'], 'asked once')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(done, false)
  l.saved(2, true)
  l.saved(1, false)
  await first
  // Asked anew the next time.
  void l.ask(1)
  assert.equal(p.sent.length, 2)
  l.saved(1, false)
})

test('a page that never answers holds it no longer than the deadline; one that is gone, not at all', async () => {
  const l = leaving(20)
  const [hung, other, dead] = [page(1), page(2), page(3)]
  for (const p of [hung, other, dead]) l.keeps(p)
  dead.dead = true
  assert.equal(l.ask(3), null)
  const all = l.all()
  l.saved(2, false)
  await all
  assert.deepEqual([hung.sent.length, other.sent.length, dead.sent.length], [1, 1, 0])
  const slow = leaving(60_000)
  slow.keeps(hung)
  const asked = slow.ask(1)!
  slow.gone(1)
  await asked
  assert.equal(slow.ask(1), null)
})

test('before the storage goes too, a draft in it is no copy, and a page that does not answer may have one', async () => {
  const l = leaving(1000)
  const said: unknown[] = []
  l.keeps({ id: 1, isDestroyed: () => false, send: (_, drafts) => void said.push(drafts) })
  const plain = l.ask(1)!
  const drafts = l.ask(1, true)!
  l.saved(1, false)
  assert.equal(await plain, false)
  await new Promise((r) => setImmediate(r))
  // Its first answer was to another question.
  assert.deepEqual(said, [false, true])
  l.saved(1, true)
  assert.equal(await drafts, true)
  const hung = leaving(10)
  hung.keeps(page(2))
  assert.equal(await hung.ask(2), false)
  assert.equal(await hung.ask(2, true), true)
})

test('the person is asked of each page that has the only copy of a text, and going back to one keeps them all', async () => {
  for (const [says, goes, asked] of [
    [{ 1: true, 3: true }, [1, 3], [1, 3]],
    [{ 1: false, 3: true }, null, [1]],
    [{ 1: true, 3: false }, null, [1, 3]],
  ] as const) {
    const l = leaving(1000)
    for (const id of [1, 2, 3]) l.keeps(page(id))
    const questions: number[] = []
    // Page 4 keeps no text.
    const all = mayGo([...l.pages(), 4], l.ask, async (id) => (questions.push(id), says[id as 1 | 3]))
    l.saved(1, true)
    l.saved(2, false)
    l.saved(3, true)
    assert.deepEqual(await all, goes)
    assert.deepEqual(questions, asked)
  }
})

test('what is typed after a page has answered is asked about too, before its storage goes', async () => {
  for (const [lose, goes] of [[true, true], [false, false]] as const) {
    /** What each window has that is nowhere else, and whether it can be typed in. */
    const typed = new Map([[1, ''], [2, 'two']])
    const shown = new Map([[1, true], [2, true]])
    const given = new Set<number>()
    const questions: number[] = []
    const windows = [1, 2].map((id) => ({ id, hide: () => void shown.set(id, false), show: () => void shown.set(id, true) }))
    const may = async (ids: number[], gave: (id: number) => void) => {
      const lost = await mayGo(ids, (id) => (given.has(id) ? null : Promise.resolve(typed.get(id) !== '')), async (id) => {
        questions.push(id)
        // While they read the question about the second window, they type in the first one.
        if (id === 2 && shown.get(1)) typed.set(1, 'typed meanwhile')
        return id === 2 || lose
      }, gave)
      for (const id of lost ?? []) given.add(id)
      return lost !== null
    }
    assert.equal(await mayGoForGood(windows, may), goes)
    assert.deepEqual(questions, [2, 1], 'each once')
    assert.deepEqual([...shown.values()], goes ? [false, false] : [true, true])
  }
  // Gone back to at the first question: no window was hidden.
  const windows = [{ id: 1, hide: () => assert.fail('it stays'), show: () => assert.fail('it was not hidden') }]
  assert.equal(await mayGoForGood(windows, async () => false), false)
})

test('a text given up is given up as it was: nothing more is typed there while the person is asked about the next one', async () => {
  for (const second of [true, false]) {
    const typed = new Map([[1, 'one'], [2, 'two']])
    const shown = new Map([[1, true], [2, true], [3, true]])
    const given = new Map<number, string>()
    const windows = [1, 2, 3].map((id) => ({ id, hide: () => void shown.set(id, false), show: () => void shown.set(id, true) }))
    const may = async (ids: number[], gave: (id: number) => void) => {
      const lost = await mayGo(ids, (id) => (given.has(id) ? null : Promise.resolve(typed.has(id))), async (id) => {
        // While they read the question about the second window, they type on in the first one, if it is there.
        if (id === 2 && shown.get(1)) typed.set(1, 'one, and typed meanwhile')
        if (id === 1) given.set(1, typed.get(1)!)
        return id === 1 || second
      }, gave)
      for (const id of lost ?? []) given.set(id, given.get(id) ?? typed.get(id)!)
      return lost !== null
    }
    assert.equal(await mayGoForGood(windows, may), second)
    assert.equal(given.get(1), typed.get(1), 'what goes is what they were asked about')
    assert.deepEqual([...shown.values()], [!second, !second, !second], 'all go, or all are there again')
  }
})

test('a page that does not answer, or is gone, claims no text: its own question is left to it', async () => {
  const l = leaving(10)
  l.keeps(page(1))
  l.keeps(page(2))
  const all = mayGo(l.pages(), l.ask, async () => assert.fail('nobody is asked'))
  l.gone(2)
  assert.deepEqual(await all, [])
})

test('a page with the only copy of a text keeps its window unless the person says to lose it', () => {
  for (const [answer, goes] of [[LOSE_TEXT.cancelId, false], [1, true]] as const) {
    const did: string[] = []
    holding({ preventDefault: () => void did.push('goes') }, () => answer, () => void did.push('stays'))
    assert.deepEqual(did, [goes ? 'goes' : 'stays'])
  }
})

test('a port changed again while the pages save: the windows go to the one heard last', async () => {
  let at: number | null = 1
  const moved: number[] = []
  const saves: (() => void)[] = []
  const to = portMover(() => at, () => new Promise<void>((r) => void saves.push(r)), (p) => void (moved.push(p), (at = p)))
  to(2)
  to(1)
  saves.splice(0).forEach((r) => r())
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(moved, [], 'back before anything moved')
  to(2)
  to(3)
  saves.splice(0).forEach((r) => r())
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(moved, [3])
  to(4)
  at = null
  saves.splice(0).forEach((r) => r())
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(moved, [3], 'the connection is gone')
})

test('what main refused while it had no daemon is said again until it hears it', async () => {
  let asks = 0
  untilHeard(() => (++asks < 3 ? Promise.reject(new Error('refused')) : Promise.resolve()), 1)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(asks, 3)
  let again = 0
  untilHeard(() => (again++, Promise.reject(new Error('refused'))), 1)()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(again, 1)
})
