// The two rules of a typed text (typed.ts) in random orders of what the person, other programs, the connection, the disk
// and the browser's storage do: typed text is never gone without a choice, also when the file gets another name, and
// somebody else's text that the person has not seen is never written over without a click. A run is its seed: a failure
// prints it, with what was done.

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { pane, run, world } from '../../test/files-world.ts'
import { SAVE_AFTER, type Version } from './documents.ts'

vi.mock('../ui/toast.tsx', () => ({ toast: () => {} }))
beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const RUNS = Number(process.env.FILES_RUNS ?? 1500)
const FIRST = Number(process.env.FILES_SEED ?? 1)
const STEPS = 40

function dice(seed: number) {
  let a = seed
  const next = () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { chance: (p: number) => next() < p, of: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]! }
}

async function one(seed: number, did: string[]) {
  const d = dice(seed)
  const o = { full: false }
  const w = world(o)
  let p: Awaited<ReturnType<typeof w.page>> | null = null
  let count = 0
  /** The name the file has now. */
  let at = 'a.md'
  /** The file, by its pane when it has one, as a pane asks for it. */
  const file = () => Object.values(w.files()).find((f) => f.path === at) ?? { project: 'p1', path: at }
  /** What the person has: the text they typed last. Null once they gave it up. */
  let mine: string | null = null
  /** It was on the disk, and somebody else changed the file since. */
  let overtaken = false
  /** What other programs wrote: typed again, it is an undo, and nothing of the person's own. */
  const others = ['one']
  const typed: string[] = []
  /** The texts they have seen under their own, typed, or chose over. */
  const seen = new Set<string>()
  /** How many of the texts the page was given are counted as seen, and whether it was typed in since the last one. */
  let looked = 0
  let typedSince = false
  /** Given up while they were on their way: the disk may take them all the same. */
  const dropped = new Set<string>()
  const held: (() => void)[] = []

  const look = () => {
    if (!p) return
    if (p.shown.length > looked) typedSince = false
    for (; looked < p.shown.length; looked++) seen.add(p.shown[looked]!.text)
  }
  const has = (text: string) => {
    // The same text again is no edit.
    if (text !== mine) overtaken = false
    mine = text
    typed.push(text)
    seen.add(text)
  }
  const leavePage = () => {
    p?.edits.end()
    p = null
  }
  const newPage = async () => {
    leavePage()
    if (!Object.values(w.files()).some((f) => f.path === at)) w.setFiles({ 3: pane(3, at, { generation: ++count }) })
    if (w.on(at) === undefined) await w.docs.gone(file())
    void w.page(at).then(
      (x) => (p = x),
      () => {},
    )
    await run(50)
    looked = 0
    look()
    const v = w.docs.view(file())
    if (v?.conflict?.draft && v.text !== mine) has(v.text)
  }
  /** Somebody else's. */
  const outside = (text: string | null) => {
    if (mine !== null && w.on(at) === mine) overtaken = true
    if (text === null) w.gone(at)
    else {
      if (!others.includes(text)) others.push(text)
      w.write(at, text)
    }
  }
  const fresh = (who: string) => `${who} ${++count}`

  /** The person undid what they typed, back to a text that was on the disk, and somebody else has changed or deleted it. */
  const nothing = () => mine !== null && (others.includes(mine) || w.saved.includes(mine)) && (w.on(at) === undefined || w.theirs(at))
  const safe = (): boolean =>
    mine === null || overtaken || dropped.has(w.on(at) ?? '') || (w.on(at) === mine && !w.flying().some((t) => t !== mine && !dropped.has(t))) || [...w.kept.values(), ...w.left.values()].some((x) => x.text === mine) || nothing()

  const acts: [string, number, () => unknown][] = [
    ['type', 6, () => p && (has(fresh('mine')), (typedSince = true), p.type(mine!))],
    ['undo', 3, () => p && (has(d.of([...others, ...typed])), (typedSince = true), p.type(mine!))],
    [
      'crossed',
      4,
      () => {
        if (!p || p.shown.length < 2 || typedSince) return
        const [before, ...after] = p.shown.slice(-2)
        for (const s of after) if (!typed.includes(s.text) && s.text !== before!.text) seen.delete(s.text)
        has(fresh('mine'))
        p.edits.edited(mine!, before!.at)
        looked = p.shown.length
        typedSince = true
      },
    ],
    ['theirs', 4, () => outside(fresh('theirs'))],
    ['theirs again', 2, () => outside(d.of(others))],
    ['gone', 2, () => outside(null)],
    ['folder', 1, () => w.folder(d.chance(0.6))],
    ['told', 5, () => w.live() && w.told(at)],
    ['connection', 3, () => w.connect(!w.live())],
    ['answers', 5, () => w.s.next.push(d.of(['lost before', 'lost after', 'cut after', 'cut after', 'full', 'kept'] as const))],
    ['held', 3, () => w.s.next.push(() => new Promise((r) => held.push(r)))],
    ['cut', 2, () => w.s.next.push(async () => (w.connect(false), Promise.reject(new TypeError('cut off'))))],
    [
      'written between',
      2,
      () => w.s.next.push(async () => outside(fresh('theirs'))),
    ],
    ['release', 5, () => held.splice(0).forEach((go) => go())],
    ['storage', 1, () => (o.full = !o.full)],
    ['key', 3, () => p?.edits.save(true, true)],
    ['leave', 2, () => p?.edits.save(false, false)],
    ['page', 3, newPage],
    [
      'keep mine',
      4,
      () => {
        const disk = w.docs.view(file())?.conflict?.disk
        if (!disk) return
        if (disk !== 'gone' && disk.text !== null) seen.add(disk.text)
        void w.docs.keepMine(file(), disk)
      },
    ],
    [
      'take',
      1,
      () => {
        const disk = w.docs.view(file())?.conflict?.disk
        if (!disk || disk === 'gone') return
        mine = null
        w.docs.take(file())
      },
    ],
    [
      'close',
      2,
      async () => {
        const f = Object.values(w.files()).find((x) => x.path === at)
        const asked = f && w.docs.closing({ file: f.id, generation: f.generation })
        if (!asked) return
        let may: boolean | 'opened' | undefined
        void asked.then((x) => (may = x))
        await run(6000)
        if (may === undefined) throw new Error('the close hangs')
        if (may) expect(safe(), 'closed without a word').toBe(true)
        else {
          const lose = d.chance(0.4)
          w.docs.answer(file(), lose)
          if (!lose) return
          mine = null
          for (const t of w.flying()) dropped.add(t)
        }
        leavePage()
        w.setFiles({})
      },
    ],
    [
      'close, and open again before it is closed',
      2,
      async () => {
        const f = Object.values(w.files()).find((x) => x.path === at)
        const asked = f && w.docs.closing({ file: f.id, generation: f.generation })
        if (!asked) return
        await run(d.of([0, 20, 400, 6000]))
        // The daemon refuses the close from then on.
        w.setFiles({ [f.id]: { ...f, opens: (f.opens ?? 0) + 1 } })
        if (p) {
          expect(p.held(), 'opened again, it can be typed in').toBe(false)
          look()
          has(fresh('mine'))
          typedSince = true
          p.type(mine!)
        }
        await run(6000)
        if ((await asked) === false) w.docs.answer(file(), false)
      },
    ],
    [
      'rename',
      4,
      () => {
        const f = Object.values(w.files()).find((x) => x.path === at)
        // Only an open file takes what was typed along; a draft of a pane that is gone waits under its own name.
        if (!f || w.on(at) === undefined || [...w.left.values()].some((x) => x.file !== f.id || x.generation !== f.generation)) return
        const to = at === 'a.md' ? 'c.md' : 'a.md'
        w.rename(at, to)
        at = to
      },
    ],
    ['closed elsewhere', 1, () => (leavePage(), w.setFiles({}))],
    [
      'another window',
      2,
      async () => {
        // The browser asks, and the person says to lose it.
        if (w.docs.loose()) mine = null
        p = null
        w.crash()
        // What it had sent still gets there, or its connection takes it along: nothing of it comes later than that.
        const last = held.splice(0)
        if (d.chance(0.5)) last.forEach((go) => go())
        await run()
        w.another()
        if (mine !== null) expect(safe(), 'lost with its window').toBe(true)
        await newPage()
      },
    ],
  ]
  // Some of them each time, so that the few that make a rare order meet more often.
  const some = acts.filter(([name]) => name === 'type' || d.chance(0.6))
  const all = some.flatMap(([name, times, act]) => Array.from({ length: times }, () => [name, act] as const))

  const check = () => {
    look()
    for (const x of w.written.splice(0)) if (x.theirs && !seen.has(x.was!)) throw new Error(`"${x.text}" went over "${x.was}", which nobody has seen`)
    const v = w.docs.view(file())
    if (mine !== null && v?.unsaved && v.text !== mine) throw new Error(`the window has "${v.text}", and "${mine}" was typed`)
    if (!w.docs.loose() && !safe()) throw new Error(`"${mine}" is nowhere, and nobody was told`)
  }

  await newPage()
  for (let n = 0; n < STEPS; n++) {
    const [name, act] = d.of(all)
    did.push(name)
    // oxlint-disable-next-line no-await-in-loop -- one thing after another
    await act()
    await run(d.of([0, 0, 100, 600, SAVE_AFTER, 3000]))
    check()
  }
  // Nothing is in the way any more: all of it is on the disk, or waits for the person, whose choice puts it there.
  did.push('the end')
  w.s.next.length = 0
  held.splice(0).forEach((go) => go())
  o.full = false
  w.folder(true)
  if (!w.live()) w.connect(true)
  if (!p) await newPage()
  await run(SAVE_AFTER * 10)
  w.told(at)
  await run(SAVE_AFTER * 10)
  check()
  for (let n = 0; n < 4 && w.docs.view(file())?.conflict; n++) {
    const disk = w.docs.view(file())!.conflict!.disk as Version | 'gone'
    if (disk !== 'gone' && disk.text !== null) seen.add(disk.text)
    void w.docs.keepMine(file(), disk)
    await run(SAVE_AFTER)
    check()
  }
  expect(w.docs.view(file())?.unsaved ?? false, 'still not saved').toBe(false)
  expect(w.docs.loose()).toBe(false)
  if (!overtaken && !nothing() && !dropped.has(w.on(at) ?? '') && mine !== null) expect(w.on(at)).toBe(mine)
  expect(w.kept.size, 'a draft of a saved text').toBe(0)
}

it('typed_text_survives_any_order', { timeout: 120_000 }, async () => {
  for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
    const did: string[] = []
    try {
      // oxlint-disable-next-line no-await-in-loop -- one clock
      await one(seed, did)
    } catch (e) {
      throw new Error(`seed ${seed}: ${(e as Error).message}\n${did.join(', ')}`, { cause: e })
    }
    vi.clearAllTimers()
  }
})
