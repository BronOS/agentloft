// What a person typed, on every way out: against a small daemon that keeps files as the real one does (a save names the
// version it goes over, and is refused over another).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { draft, nothing, pane, run, world } from '../../test/files-world.ts'
import { SAVE_AFTER, whole, type Version } from './documents.ts'
import { lineEnds } from './typed.ts'

const toasts = vi.hoisted(() => [] as string[])
vi.mock('../ui/toast.tsx', () => ({ toast: (words: string) => void toasts.push(words) }))

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  toasts.length = 0
})

const version = (v: Version | 'gone' | undefined) => (v === undefined || v === 'gone' ? v : v.text)

/** The person typed, and somebody else wrote to the file. */
async function conflict() {
  const w = world()
  const p = await w.page()
  p.type('mine')
  w.write('a.md', 'theirs')
  w.told('a.md')
  await run(SAVE_AFTER * 3)
  expect(w.on()).toBe('theirs')
  const c = w.view()!.conflict!
  expect(version(c.disk)).toBe('theirs')
  expect(w.view()).toMatchObject({ text: 'mine', unsaved: true })
  expect(w.kept.get('a.md')?.text).toBe('mine')
  return { w, p, disk: c.disk }
}

describe('before the disk is read for a download', () => {
  it('what is typed in the file, or in a file of the folder, is saved; what cannot be is named', async () => {
    const w = world()
    w.write('docs/x.md', 'x')
    w.setFiles({ 3: pane(3, 'a.md'), 4: pane(4, 'docs/x.md') })
    const [a, x] = [await w.page(), await w.page('docs/x.md')]
    const settled = async (path: string) => {
      const left = w.docs.settled('p1', path)
      await run()
      return left
    }
    a.late('mine')
    x.type('my x')
    expect(await settled('doc')).toEqual([])
    expect([w.on(), w.on('docs/x.md')], 'neither is there').toEqual(['one', 'x'])
    expect(await settled('a.md')).toEqual([])
    expect([w.on(), w.on('docs/x.md')], 'also what the page still had').toEqual(['mine', 'x'])
    expect(await settled('docs')).toEqual([])
    expect(w.on('docs/x.md')).toBe('my x')
    x.type('again')
    w.write('docs/x.md', 'theirs')
    expect(await settled('docs')).toEqual(['docs/x.md'])
    expect(w.on('docs/x.md'), 'only the person’s choice goes over it').toBe('theirs')
    expect(await settled('a.md')).toEqual([])
  })
})

describe('saving', () => {
  it('waits a second after the last edit, and saves on leaving at once', async () => {
    const w = world()
    const p = await w.page()
    p.type('one 1')
    expect(w.view()).toMatchObject({ unsaved: true, text: 'one 1' })
    await run(SAVE_AFTER - 100)
    p.type('one 12')
    await run(SAVE_AFTER - 100)
    expect(w.saved).toEqual([])
    await run(200)
    expect(w.saved).toEqual(['one 12'])
    expect(w.view()).toMatchObject({ unsaved: false, said: 'saved', conflict: null })
    expect(w.kept.size).toBe(0)
    p.type('one 123')
    p.edits.save(false, false)
    await run()
    expect(w.on()).toBe('one 123')
  })

  it('sends one text at a time, each over the version the last one made', async () => {
    const w = world()
    const p = await w.page()
    let go = nothing
    w.s.next.push(() => new Promise((r) => (go = r)))
    p.type('a')
    p.edits.save(true, true)
    await run()
    for (const t of ['ab', 'abc']) {
      p.type(t)
      p.edits.save(true, true)
    }
    await run()
    expect(w.calls.filter((c) => c.method === 'files.save')).toHaveLength(1)
    go()
    await run(SAVE_AFTER)
    expect(w.on()).toBe('abc')
    expect(w.most()).toBe(1)
    expect(w.view()).toMatchObject({ unsaved: false, conflict: null })
  })

  it('keeps the text of a save that fails, says why, and saves it when asked again', async () => {
    const w = world()
    const p = await w.page()
    w.s.next.push('full')
    p.type('mine')
    await run(SAVE_AFTER)
    expect(w.view()).toMatchObject({ unsaved: true, text: 'mine', failed: 'The disk is full.' })
    expect(w.kept.get('a.md')?.text).toBe('mine')
    w.docs.save(w.A)
    await run()
    expect(w.on()).toBe('mine')
    expect(w.view()).toMatchObject({ unsaved: false, failed: null })
  })

  it('reads the file when an answer was lost: written, it is saved; not written, it is sent again', async () => {
    for (const how of ['lost after', 'lost before'] as const) {
      const w = world()
      const p = await w.page()
      w.s.next.push(how)
      p.type('mine')
      await run(SAVE_AFTER)
      expect(w.on(), how).toBe('mine')
      expect(w.saved, how).toEqual(['mine'])
      expect(w.view(), how).toMatchObject({ unsaved: false, conflict: null })
    }
  })

  it('a lost answer over a file somebody changed since is a conflict, never a second write', async () => {
    const w = world()
    const p = await w.page()
    w.s.next.push(async () => {
      w.write('a.md', 'theirs')
      throw new TypeError('cut off')
    })
    p.type('mine')
    await run(SAVE_AFTER)
    expect(w.on()).toBe('theirs')
    expect(version(w.view()?.conflict?.disk)).toBe('theirs')
  })

  it('a page whose opener does not write changes nothing', async () => {
    const w = world()
    const p = await w.page('a.md', false)
    p.type('mine')
    p.edits.save(true, true)
    await run(SAVE_AFTER * 2)
    expect(w.view()).toMatchObject({ text: 'one', unsaved: false })
    expect(w.calls.some((c) => c.method === 'files.save')).toBe(false)
  })

  it('takes no edit over a text the page was never given', async () => {
    const w = world()
    const p = await w.page()
    p.edits.edited('mine', p.shown.at(-1)!.at + 1)
    await run(SAVE_AFTER)
    expect(w.on()).toBe('one')
  })

  it('typing keeps a preview', async () => {
    const w = world()
    w.setFiles({ 3: pane(3, 'a.md', { preview: true }) })
    const p = await w.page()
    p.type('mine')
    await run()
    expect(w.files()[3]!.preview).toBe(false)
  })
})

describe('a file changed on disk', () => {
  it('shows the new text when nothing was typed', async () => {
    const w = world()
    const p = await w.page()
    w.write('a.md', 'two')
    w.told('a.md')
    await run()
    expect(p.text()).toBe('two')
    expect(w.view()).toMatchObject({ said: 'changed', unsaved: false })
    await run(8000)
    expect(w.view()?.said).toBe(null)
  })

  it('is a conflict when something was: typing and leaving save nothing over it', async () => {
    const { w, p } = await conflict()
    p.type('mine too')
    p.edits.save(false, false)
    p.edits.save(true, true)
    await w.docs.leaving()
    await run(SAVE_AFTER * 2)
    expect(w.on()).toBe('theirs')
    expect(w.view()).toMatchObject({ text: 'mine too', unsaved: true })
  })

  it('Keep mine writes over the version shown, and over no later one', async () => {
    const { w, disk } = await conflict()
    w.write('a.md', 'theirs again')
    const kept = w.docs.keepMine(w.A, disk)
    await run()
    expect(await kept).toBe(false)
    expect(w.on()).toBe('theirs again')
    const now = w.view()!.conflict!.disk
    expect(version(now)).toBe('theirs again')
    const again = w.docs.keepMine(w.A, now)
    await run()
    expect(await again).toBe(true)
    expect(w.on()).toBe('mine')
    expect(w.kept.size).toBe(0)
  })

  it('Take the one on disk gives the page that text, and an edit that crossed it is not lost', async () => {
    const { w, p } = await conflict()
    const before = p.shown.at(-1)!.at
    w.docs.take(w.A)
    await run()
    expect(p.text()).toBe('theirs')
    expect(w.view()).toMatchObject({ text: 'theirs', unsaved: false, conflict: null })
    expect(w.kept.size).toBe(0)
    // Typed over the older text, on its way when the person chose.
    p.edits.edited('mine and more', before)
    await run(SAVE_AFTER * 2)
    expect(w.on()).toBe('theirs')
    expect(w.view()).toMatchObject({ text: 'mine and more', unsaved: true })
    expect(version(w.view()!.conflict!.disk)).toBe('theirs')
  })

  it('settles by itself when both are the same text', async () => {
    const w = world()
    const p = await w.page()
    p.type('mine')
    w.write('a.md', 'mine')
    w.told('a.md')
    await run()
    expect(w.view()).toMatchObject({ unsaved: false, conflict: null, said: 'saved' })
  })

  it('names the file that holds a second text', async () => {
    const w = world()
    const p = await w.page()
    w.s.next.push('kept')
    p.type('mine')
    await run(SAVE_AFTER)
    expect(w.view()?.conflict?.other).toBe('.al-kept-a.md')
  })

  it('gone, it is made again only when the person says so', async () => {
    const w = world()
    const p = await w.page()
    p.type('mine')
    w.gone()
    await run(SAVE_AFTER * 3)
    expect(w.on()).toBe(undefined)
    expect(w.view()?.conflict?.disk).toBe('gone')
    const made = w.docs.keepMine(w.A, 'gone')
    await run()
    expect(await made).toBe(true)
    expect(w.on()).toBe('mine')
  })
})

describe('the ways out', () => {
  it('a page that goes and comes back has what was typed', async () => {
    const w = world()
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    p.edits.end()
    await run(SAVE_AFTER * 5)
    expect(w.on()).toBe('one')
    expect(w.kept.get('a.md')?.text).toBe('mine')
    // The daemon has other numbers for its panes now.
    w.connect(true)
    w.setFiles({ 7: pane(7, 'a.md', { generation: 5 }) })
    const again = await w.page()
    expect(again.text()).toBe('mine')
    await run()
    expect(w.on()).toBe('mine')
    expect(w.view()).toMatchObject({ unsaved: false, conflict: null })
  })

  it('whose file lost its pane and can have none now is kept, and is there when the file opens again', async () => {
    const o: Parameters<typeof world>[0] = { panes: 'all taken' }
    const w = world(o)
    const p = await w.page()
    p.type('mine')
    p.edits.end()
    w.setFiles({})
    await run(SAVE_AFTER * 5)
    expect(w.calls.some((c) => c.method === 'files.open')).toBe(true)
    expect([w.on(), w.kept.get('a.md')?.text]).toEqual(['one', 'mine'])
    delete o.panes
    w.setFiles({ 7: pane(7, 'a.md') })
    const again = await w.page()
    expect(again.text()).toBe('mine')
    expect(w.view()).toMatchObject({ unsaved: true, failed: expect.any(String) })
    again.type('mine and more')
    await run(SAVE_AFTER)
    expect(w.on()).toBe('mine and more')
  })

  it('typed in the last moment of a page that is gone, it still counts, unless the next page was typed in', async () => {
    const w = world()
    const old = await w.page()
    old.edits.end()
    old.type('last words')
    expect(w.view()?.text).toBe('last words')
    const now = await w.page()
    now.type('newer')
    old.type('older')
    expect(w.view()?.text).toBe('newer')
    // The other way round, the later page's last words are the latest.
    now.edits.end()
    const third = await w.page()
    third.edits.end()
    third.type('latest')
    expect(w.view()?.text).toBe('latest')
  })

  it('a preview another window gave to the next file opens again', async () => {
    const w = world()
    w.setFiles({ 3: pane(3, 'a.md', { preview: true }) })
    const p = await w.page()
    // The other window was first: this one's keep is for a generation that is over.
    w.setFiles({ 3: pane(3, 'b.md', { preview: true, generation: 2 }) })
    p.edits.end()
    p.type('mine')
    await run(SAVE_AFTER * 2)
    expect(w.calls.find((c) => c.method === 'files.open')?.params).toEqual({ project: 'p1', path: 'a.md', keep: true, pane: true })
    expect(w.on()).toBe('mine')
    expect(w.on('b.md')).toBe('other')
  })

  it('closing saves first what the page has not handed over yet', async () => {
    const w = world()
    const p = await w.page()
    expect(w.docs.closing({ file: 3, generation: 2 })).toBe(null)
    p.late('mine')
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run()
    expect(await may).toBe(true)
    expect(w.on()).toBe('mine')
  })

  it('closing asks when the text cannot be saved; without saving, only the draft goes too', async () => {
    const w = world()
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    await run()
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run(6000)
    expect(await may).toBe(false)
    expect(w.view()?.asking).toBe(true)
    w.docs.answer(w.A, false)
    expect(w.view()).toMatchObject({ asking: false, text: 'mine', unsaved: true })
    w.docs.answer(w.A, true)
    await run()
    expect(p.text()).toBe('one')
    expect(w.kept.size).toBe(0)
  })

  it('a window that goes hands over, saves, and has a draft of what it could not save', async () => {
    const w = world()
    const p = await w.page()
    p.late('mine')
    const left = w.docs.leaving()
    await run()
    await left
    expect(w.on()).toBe('mine')
    w.connect(false)
    p.late('mine 2')
    const offline = w.docs.leaving()
    await run()
    await offline
    expect(w.kept.get('a.md')?.text).toBe('mine 2')
    expect(w.docs.loose()).toBe(false)
    // The app forgets the daemon, and the draft goes with its storage.
    expect(w.docs.loose(true)).toBe(true)
    w.connect(true)
    await run(SAVE_AFTER)
    expect(w.docs.loose(true)).toBe(false)
  })

  it('without storage it says that nothing else has the text', async () => {
    const w = world({ full: true })
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    await run()
    expect(w.view()?.loose).toBe(true)
    expect(w.docs.loose()).toBe(true)
  })
})

/** An agent wrote in the moment before the page handed over what was typed. */
async function crossed(o: Parameters<typeof world>[0] = {}) {
  const w = world(o)
  const p = await w.page()
  const before = p.shown.at(-1)!.at
  w.write('a.md', 'theirs')
  w.told('a.md')
  await run()
  p.edits.edited('mine', before)
  await run(SAVE_AFTER)
  expect(version(w.view()?.conflict?.disk)).toBe('theirs')
  return { w, p }
}

describe('typed over a text that was gone by then', () => {
  it('only a choice ends the conflict: no later look at the disk does', async () => {
    const { w, p } = await crossed()
    w.told('a.md')
    await run(SAVE_AFTER * 2)
    w.connect(false)
    w.connect(true)
    await run(SAVE_AFTER * 2)
    p.type('mine and more')
    // Nor one after the disk said something else in between.
    w.write('a.md', 'third')
    w.told('a.md')
    await run(SAVE_AFTER * 2)
    w.write('a.md', 'theirs')
    w.told('a.md')
    await run(SAVE_AFTER * 2)
    expect(w.on()).toBe('theirs')
    expect(w.saved).toEqual([])
    const kept = w.docs.keepMine(w.A, w.view()!.conflict!.disk)
    await run()
    expect(await kept).toBe(true)
    expect(w.on()).toBe('mine and more')
  })

  it('its draft never says that the file is as it was, and the save key alone writes nothing', async () => {
    const { w } = await crossed()
    const d = w.kept.get('a.md')!
    const next = world()
    next.write('a.md', 'theirs')
    next.left.set('a.md', d)
    const p = await next.page()
    expect(next.view()!.base.revision).not.toBe((next.view()!.conflict!.disk as Version).revision)
    p.edits.save(true, true)
    await run(SAVE_AFTER)
    expect(next.on()).toBe('theirs')
    expect(w.on()).toBe('theirs')
  })
})

/** `mine` was sent and is on the disk, its answer never came, and the person has undone it since. */
async function undone(o: Parameters<typeof world>[0] = {}) {
  const w = world(o)
  const p = await w.page()
  w.s.next.push(async () => {
    w.connect(false)
    w.write('a.md', 'mine', false)
    throw new TypeError('cut off')
  })
  p.type('mine')
  await run(SAVE_AFTER)
  p.type('one')
  await run()
  return { w, p }
}

describe('what was typed and then undone', () => {
  it('is not taken back when the answer to the save before the undo is lost', async () => {
    const w = world()
    const p = await w.page()
    w.s.next.push(async () => {
      p.type('one')
      // Written, and no answer comes.
      w.write('a.md', 'mine')
      throw new TypeError('cut off')
    })
    p.type('mine')
    await run(SAVE_AFTER * 3)
    expect(w.on()).toBe('one')
    expect(p.text()).toBe('one')
    expect(w.view()).toMatchObject({ text: 'one', unsaved: false, conflict: null })
  })

  it('is not saved while an earlier text may be on the disk: closing asks, and the next window offers it', async () => {
    const { w } = await undone()
    expect(w.view()).toMatchObject({ text: 'one', unsaved: true })
    expect(w.kept.get('a.md')?.text).toBe('one')
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run(6000)
    expect(await may).toBe(false)
    w.another()
    w.connect(true)
    const next = await w.page()
    expect(next.text()).toBe('one')
    expect(version(w.view()?.conflict?.disk)).toBe('mine')
  })

  it('is loose without storage, and goes to the disk once there is a connection', async () => {
    const { w } = await undone({ full: true })
    expect(w.docs.loose()).toBe(true)
    w.connect(true)
    await run(SAVE_AFTER)
    expect(w.on()).toBe('one')
    expect(w.view()).toMatchObject({ unsaved: false, conflict: null })
    expect(w.docs.loose()).toBe(false)
  })

  it('counts as not saved while the text before it is on its way', async () => {
    const w = world({ full: true })
    const p = await w.page()
    let go = nothing
    w.s.next.push(() => new Promise((r) => (go = r)))
    p.type('mine')
    await run(SAVE_AFTER)
    p.type('one')
    await run()
    expect(w.docs.loose()).toBe(true)
    go()
    await run(SAVE_AFTER * 2)
    expect(w.on()).toBe('one')
    expect(w.docs.loose()).toBe(false)
  })

  it('has a draft once it is known that the disk has the text before it', async () => {
    const { w } = await undone()
    w.s.next.push('full', 'full')
    w.connect(true)
    await run(SAVE_AFTER)
    expect(w.view()).toMatchObject({ text: 'one', unsaved: true, failed: 'The disk is full.' })
    expect(w.kept.get('a.md')?.text).toBe('one')
    expect(w.docs.loose()).toBe(false)
  })

  it('gives way to what somebody else wrote after it, for nothing of the person’s is left', async () => {
    const { w, p } = await undone()
    w.write('a.md', 'theirs')
    w.connect(true)
    await run(SAVE_AFTER)
    expect(p.text()).toBe('theirs')
    expect(w.view()).toMatchObject({ unsaved: false, conflict: null })
  })
})

describe('a file that is gone and wanted back', () => {
  it('is not saved until it is there, whatever its text', async () => {
    const w = world()
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    w.gone()
    w.connect(true)
    await run(SAVE_AFTER * 3)
    p.type('one')
    await run(SAVE_AFTER * 3)
    expect(w.view()?.conflict?.disk).toBe('gone')
    w.s.next.push('full')
    const made = w.docs.keepMine(w.A, 'gone')
    await run()
    expect(await made).toBe(false)
    expect(w.view()).toMatchObject({ unsaved: true, failed: 'The disk is full.' })
    expect(w.view()?.said).not.toBe('saved')
    expect(w.kept.get('a.md')?.text).toBe('one')
    expect(w.docs.loose()).toBe(false)
    w.docs.save(w.A)
    await run()
    expect(w.on()).toBe('one')
    expect(w.view()).toMatchObject({ unsaved: false, said: 'saved' })
  })

  it('nor when its folder is gone too: it says so, and makes it once the folder is there', async () => {
    const w = world()
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    w.gone()
    w.folder(false)
    w.connect(true)
    await run(SAVE_AFTER * 3)
    p.type('one')
    await run()
    const made = w.docs.keepMine(w.A, 'gone')
    await run()
    expect(await made).toBe(false)
    expect(w.view()).toMatchObject({ unsaved: true, failed: 'The folder it was in is gone too.' })
    expect(w.kept.get('a.md')?.text).toBe('one')
    // Chosen once, it is not asked again.
    w.connect(false)
    w.connect(true)
    await run()
    expect(w.view()?.conflict).toBe(null)
    w.folder(true)
    w.docs.save(w.A)
    await run()
    expect(w.on()).toBe('one')
    expect(w.view()).toMatchObject({ unsaved: false, said: 'saved' })
  })

  it('goes over no text that is there again, seen or not', async () => {
    for (const how of ['seen', 'crossed', 'draft'] as const) {
      const w = world()
      if (how === 'seen') {
        w.write('a.md', 'theirs')
        const p = await w.page()
        w.s.next.push('full')
        p.type('mine')
      } else if (how === 'crossed') {
        const p = await w.page()
        const before = p.shown.at(-1)!.at
        w.write('a.md', 'theirs')
        w.told('a.md')
        await run()
        p.edits.edited('mine', before)
      } else {
        w.write('a.md', 'theirs')
        w.left.set('a.md', draft({ text: 'mine' }))
        await w.page()
      }
      await run(SAVE_AFTER)
      w.gone()
      w.told('a.md')
      await run()
      expect(w.view()?.conflict?.disk, how).toBe('gone')
      w.write('a.md', 'theirs')
      const kept = w.docs.keepMine(w.A, 'gone')
      await run()
      expect(await kept, how).toBe(false)
      expect(w.on(), how).toBe('theirs')
      expect(version(w.view()?.conflict?.disk), how).toBe('theirs')
    }
  })
})

describe('closing', () => {
  it('what a page says after the person closed its pane opens nothing again', async () => {
    const w = world()
    const p = await w.page()
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run()
    expect(await may).toBe(true)
    w.setFiles({})
    p.edits.end()
    p.type('one\n')
    await run(SAVE_AFTER * 2)
    expect(w.calls.some((c) => c.method === 'files.open')).toBe(false)
    expect(w.on()).toBe('one')
  })

  it('nor what it says in the moment before the pane is gone', async () => {
    const w = world()
    const p = await w.page()
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run()
    await may
    p.type('one\n')
    w.setFiles({})
    await run(SAVE_AFTER * 2)
    expect(w.calls.some((c) => c.method === 'files.open')).toBe(false)
    expect(w.kept.size).toBe(0)
  })

  it('nothing can be typed in it from the first moment on, and what was on its way is saved', async () => {
    const w = world()
    const p = await w.page()
    let go = nothing
    w.s.next.push(() => new Promise((r) => (go = r)))
    p.type('mine')
    const may = w.docs.closing({ file: 3, generation: 1 })!
    expect(p.held()).toBe(true)
    await run()
    // The last key came to the page just before it was held, and it has said nothing of it yet.
    p.late('mine too')
    go()
    await run()
    expect(await may).toBe(true)
    expect(w.on()).toBe('mine too')
    expect(p.held()).toBe(true)
    // It was not closed after all.
    await run(5000)
    expect(p.held()).toBe(false)
  })

  it('a file opened again meanwhile is typed in at once, and nothing of that is lost', async () => {
    for (const when of ['while it is saved', 'once the close is sent'] as const) {
      const w = world()
      const p = await w.page()
      let go = nothing
      w.s.next.push(() => new Promise((r) => (go = r)))
      p.type('mine')
      const may = w.docs.closing({ file: 3, generation: 1 })!
      await run()
      if (when === 'once the close is sent') {
        go()
        expect(await may).toBe(true)
      }
      expect(p.held()).toBe(true)
      w.setFiles({ 3: pane(3, 'a.md', { opens: 1 }) })
      expect(p.held(), when).toBe(false)
      p.type('mine and more')
      go()
      if (when === 'while it is saved') expect(await may).toBe('opened')
      await run(SAVE_AFTER * 2)
      expect(w.on(), when).toBe('mine and more')
      expect(w.calls.some((c) => c.method === 'files.open')).toBe(false)
    }
  })

  it('a close that failed gives the page back, and what is typed then opens the file again should it be gone', async () => {
    const w = world()
    const p = await w.page()
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run()
    expect(await may).toBe(true)
    w.docs.stays(3)
    expect(p.held()).toBe(false)
    p.type('mine')
    // The answer was lost, not the close.
    w.setFiles({})
    await run(SAVE_AFTER * 2)
    expect(w.calls.some((c) => c.method === 'files.open')).toBe(true)
    expect(w.on()).toBe('mine')
  })

  it('closed once more, the first close gives nothing back', async () => {
    const w = world()
    const p = await w.page()
    await Promise.all([w.docs.closing({ file: 3, generation: 1 })!, run()])
    w.setFiles({ 3: pane(3, 'a.md', { opens: 1 }) })
    await run(3000)
    await Promise.all([w.docs.closing({ file: 3, generation: 1 })!, run()])
    await run(3000)
    expect(p.held()).toBe(true)
    await run(3000)
    expect(p.held()).toBe(false)
  })

  it('that asks the person gives the page back', async () => {
    const w = world()
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run(12_000)
    expect(await may).toBe(false)
    expect(p.held()).toBe(false)
  })

  it('a page that did not say what is typed in it: the file opens again for what it says later', async () => {
    const w = world()
    const p = await w.page()
    p.hang()
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run(1000)
    expect(await may).toBe(true)
    w.setFiles({})
    p.type('mine')
    await run(SAVE_AFTER * 2)
    expect(w.calls.some((c) => c.method === 'files.open')).toBe(true)
    expect(w.on()).toBe('mine')
  })

  it('a close that did not happen loses nothing typed later', async () => {
    const w = world()
    const p = await w.page()
    await Promise.all([w.docs.closing({ file: 3, generation: 1 })!, run()])
    p.type('mine')
    await run(SAVE_AFTER)
    expect(w.on()).toBe('mine')
  })

  it('without saving, while its text is on its way, opens nothing again once that is written', async () => {
    const w = world()
    const p = await w.page()
    let go = nothing
    w.s.next.push(() => new Promise((r) => (go = r)))
    p.type('mine')
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run(6000)
    expect(await may).toBe(false)
    w.docs.answer(w.A, true)
    w.setFiles({})
    p.edits.end()
    go()
    await run(SAVE_AFTER * 3)
    expect(w.calls.some((c) => c.method === 'files.open')).toBe(false)
    expect(w.kept.size).toBe(0)
  })

  it('without saving, and opened again: what lands of the text given up never gets between the new page and its window', async () => {
    const w = world()
    const p = await w.page()
    let go = nothing
    w.s.next.push(() => new Promise((r) => (go = r)))
    p.type('mine')
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run(6000)
    expect(await may).toBe(false)
    w.docs.answer(w.A, true)
    p.edits.end()
    w.setFiles({})
    await run(SAVE_AFTER * 2)
    w.setFiles({ 4: pane(4, 'a.md') })
    const next = await w.page()
    next.type('later')
    go()
    await run()
    expect(next.text()).toBe('one')
    next.type('later still')
    await run(SAVE_AFTER * 3)
    expect(w.view()?.text).toBe('later still')
    expect(w.on()).toBe('later still')
  })
})

describe('text whose pane cannot come back', () => {
  it('is said, once', async () => {
    for (const how of ['the file', 'the project'] as const) {
      toasts.length = 0
      const w = world()
      const p = await w.page()
      w.connect(false)
      p.type('mine')
      p.edits.end()
      if (how === 'the file') w.gone()
      else w.noProject()
      w.setFiles({})
      w.connect(true)
      await run(SAVE_AFTER * 2)
      w.setFiles({})
      await run(SAVE_AFTER)
      expect(toasts, how).toHaveLength(1)
      expect(toasts[0], how).toContain('a.md')
    }
  })
})

describe('before a window goes', () => {
  it('a draft that could not be written is tried again', async () => {
    const o = { full: true }
    const w = world(o)
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    await run()
    expect(w.docs.loose()).toBe(true)
    o.full = false
    await Promise.all([w.docs.leaving(), run()])
    expect(w.kept.get('a.md')?.text).toBe('mine')
    expect(w.docs.loose()).toBe(false)
  })

  it('the latest text is loose while it is still being written', async () => {
    const o: Parameters<typeof world>[0] = {}
    const w = world(o)
    const p = await w.page()
    w.connect(false)
    p.type('first')
    await run()
    expect(w.docs.loose()).toBe(false)
    let go = nothing
    o.slow = () => new Promise((r) => (go = r))
    p.type('second')
    await run()
    expect(w.docs.loose()).toBe(true)
    o.slow = undefined
    go()
    await run()
    expect(w.docs.loose()).toBe(false)
  })

  it('the app asks as a browser does when the only copy would be lost', async () => {
    for (const [app, asks] of [['browser', true], ['app', true], ['an app too old to ask', false]] as const) {
      vi.resetModules()
      const bridge = app === 'browser' ? null : app === 'app' ? { onLeaving: () => nothing } : {}
      vi.doMock('@agentloft/sdk/bridge.ts', () => ({ bridge: undefined, appWindow: bridge }))
      const heard = new Map<string, (e: Event) => void>()
      vi.stubGlobal('addEventListener', (type: string, l: (e: Event) => void) => void heard.set(type, l))
      const w = world()
      vi.stubGlobal('fetch', w.fetch)
      const fresh = await import('./documents.ts')
      const docs = fresh.documentsOf(w.session)
      w.connect(false)
      const edits = docs.open(w.A, true, { change: nothing, flush: async () => {}, hold: nothing })
      w.connect(true)
      const got = (await docs.text({ id: 3, generation: 1, ...w.A }, true, new AbortController().signal, nothing)) as { at: number }
      w.connect(false)
      edits.edited('mine', got.at)
      await run()
      const e = new Event('beforeunload', { cancelable: true })
      heard.get('beforeunload')?.(e)
      expect(e.defaultPrevented, app).toBe(asks)
      vi.unstubAllGlobals()
      vi.doUnmock('@agentloft/sdk/bridge.ts')
    }
  })
})

describe('a rename through agentloft', () => {
  const B = { project: 'p1', path: 'src/new.md' }

  it('takes the typed text along, and its page types on in the same file', async () => {
    const w = world()
    const p = await w.page()
    p.type('mine')
    w.rename('a.md', 'src/new.md')
    expect(w.view()).toBeNull()
    expect(w.docs.view(B)).toMatchObject({ text: 'mine', unsaved: true, conflict: null })
    p.type('mine and more')
    await run(SAVE_AFTER * 2)
    expect(w.on('src/new.md')).toBe('mine and more')
    expect(w.on('a.md')).toBeUndefined()
    expect(w.docs.view(B)).toMatchObject({ unsaved: false, conflict: null })
    expect([w.kept.size, p.shown.length]).toEqual([0, 1])
    expect(toasts).toEqual([])
  })

  it('in the middle of a save asks nothing, and writes the text once more under the new name', async () => {
    const w = world()
    const p = await w.page()
    let go = nothing
    w.s.next.push(() => new Promise((r) => (go = r)))
    p.type('mine')
    p.edits.save(true, true)
    await run()
    w.rename('a.md', 'src/new.md')
    go()
    await run(SAVE_AFTER)
    expect(w.on('src/new.md')).toBe('mine')
    expect(w.on('a.md')).toBeUndefined()
    expect(w.docs.view(B)).toMatchObject({ unsaved: false, conflict: null })
  })

  it('finds what a window that is gone typed under the old name', async () => {
    const w = world()
    const p = await w.page()
    w.s.next.push('full')
    p.type('mine')
    await run()
    w.crash()
    w.another()
    w.rename('a.md', 'src/new.md')
    const next = await w.page('src/new.md')
    expect(next.text()).toBe('mine')
    expect(w.docs.view(B)?.conflict?.draft).toBeTruthy()
  })

  it('a conflict goes along, and so does the choice', async () => {
    const { w, disk } = await conflict()
    w.rename('a.md', 'src/new.md')
    await run()
    await Promise.all([w.docs.keepMine(B, w.docs.view(B)!.conflict!.disk), run(SAVE_AFTER)])
    expect(version(disk)).toBe('theirs')
    expect(w.on('src/new.md')).toBe('mine')
  })

  it('a text typed in a file that is gone goes nowhere else', async () => {
    const w = world()
    const p = await w.page()
    p.type('mine')
    w.gone()
    w.told('a.md')
    await run(SAVE_AFTER * 2)
    expect(w.view()).toMatchObject({ text: 'mine', unsaved: true, conflict: { disk: 'gone' } })
    expect(w.kept.get('a.md')?.text).toBe('mine')
    await Promise.all([w.docs.keepMine(w.A, 'gone'), run(SAVE_AFTER)])
    expect(w.on()).toBe('mine')
  })
})

describe('a draft an earlier window left', () => {
  it('is offered, and goes to the disk only when the person says so', async () => {
    const w = world()
    w.left.set('a.md', draft())
    const p = await w.page()
    expect(p.text()).toBe('typed then')
    expect(w.view()?.conflict).toMatchObject({ draft: 5 })
    p.edits.save(false, false)
    await w.docs.leaving()
    await run(SAVE_AFTER * 2)
    expect(w.on()).toBe('one')
    // The save key accepts it: the file is as it was then.
    p.edits.save(true, true)
    await run()
    expect(w.on()).toBe('typed then')
    expect(w.kept.size).toBe(0)
  })

  it('over a file changed since, the save key alone is not enough', async () => {
    const w = world()
    w.write('a.md', 'changed since')
    w.left.set('a.md', draft())
    const p = await w.page()
    p.edits.save(true, true)
    await run(SAVE_AFTER)
    expect(w.on()).toBe('changed since')
    expect(version(w.view()?.conflict?.disk)).toBe('changed since')
  })

  it('that says what the disk says is nothing to ask about', async () => {
    const w = world()
    w.left.set('a.md', draft({ text: 'one' }))
    await w.page()
    await run()
    expect(w.view()?.conflict).toBe(null)
    expect(w.kept.size + w.left.size).toBe(0)
  })

  it('is offered again by the next window when what was typed here had crossed it', async () => {
    const w = world()
    const p = await w.page()
    const before = p.shown.at(-1)!.at
    p.edits.end()
    w.left.set('a.md', draft())
    const next = await w.page()
    expect(next.text()).toBe('typed then')
    p.edits.edited('mine', before)
    await run(SAVE_AFTER)
    expect(w.view()).toMatchObject({ text: 'mine', conflict: { draft: null } })
    expect(w.left.get('a.md')?.text).toBe('typed then')
    expect(w.on()).toBe('one')
  })

  it('is not saved by a look at the disk, which has what it was typed over', async () => {
    const w = world()
    w.left.set('a.md', draft())
    await w.page()
    w.told('a.md')
    await run(SAVE_AFTER * 2)
    w.connect(false)
    w.connect(true)
    await run(SAVE_AFTER * 2)
    expect(w.on()).toBe('one')
    expect(w.view()?.conflict).toMatchObject({ draft: 5 })
  })

  it('is not accepted by a save key that may not have been pressed in the page', async () => {
    const w = world()
    w.left.set('a.md', draft())
    const p = await w.page()
    p.edits.save(true, false)
    await run(SAVE_AFTER)
    expect(w.on()).toBe('one')
    expect(w.view()?.conflict).toMatchObject({ draft: 5 })
  })

  it('is offered for a file that is gone', async () => {
    const w = world()
    w.gone()
    w.left.set('a.md', draft())
    await w.docs.gone(w.A)
    expect(w.view()).toMatchObject({ text: 'typed then', unsaved: true, conflict: { disk: 'gone' } })
  })
})

describe('line ends', () => {
  it('changed alone in a file that mixes them are saved, like any edit', async () => {
    const w = world()
    w.write('a.md', 'one\r\ntwo\nthree\r\n')
    const p = await w.page()
    for (const text of ['one\ntwo\nthree\r\n', 'one\r\ntwo\r\nthree\r\n']) {
      p.type(text)
      expect(w.view()?.unsaved).toBe(true)
      await run(SAVE_AFTER)
      expect(w.on()).toBe(text)
      expect(w.view()?.unsaved).toBe(false)
    }
    // All are of one kind now, and the file keeps them, whatever the page says.
    p.type('one\ntwo\nthree\n')
    expect(w.view()?.unsaved).toBe(false)
  })

  it('of one kind are the file’s own, whatever the page has', async () => {
    const w = world()
    w.write('a.md', 'one\r\ntwo\r\n')
    const p = await w.page()
    p.type('one\ntwo\n')
    expect(w.view()?.unsaved).toBe(false)
    p.type('one\ntwo\nthree')
    await run(SAVE_AFTER)
    expect(w.on()).toBe('one\r\ntwo\r\nthree')
    expect(w.view()).toMatchObject({ unsaved: false, conflict: null })
  })

  it('that somebody else mixed under the typed text are not written over', async () => {
    const w = world()
    w.write('a.md', 'one\ntwo\n')
    const p = await w.page()
    p.type('one\ntwo\nmine')
    w.write('a.md', 'one\r\ntwo\n')
    await run(SAVE_AFTER)
    expect(w.on()).toBe('one\r\ntwo\n')
    expect(w.view()?.conflict).not.toBe(null)
  })

  it('that the person changed alone are not taken for saved when somebody else makes them all of one kind', async () => {
    const w = world()
    w.write('a.md', 'a\r\nb\n')
    const p = await w.page()
    p.type('a\nb\r\n')
    await run()
    w.write('a.md', 'a\nb\n')
    w.told('a.md')
    await run(SAVE_AFTER * 2)
    expect(w.view()).toMatchObject({ unsaved: true, text: 'a\nb\r\n', conflict: { disk: { text: 'a\nb\n' } } })
    expect(w.kept.get('a.md')?.text).toBe('a\nb\r\n')
    // Read once more, it is the same question.
    w.connect(false)
    w.connect(true)
    await run(SAVE_AFTER)
    expect(w.view()?.conflict).not.toBe(null)
    // And in the next window, which has only the draft.
    w.crash()
    w.another()
    await w.page()
    await run(SAVE_AFTER)
    expect(w.view()).toMatchObject({ unsaved: true, text: 'a\nb\r\n' })
    w.connect(false)
    w.connect(true)
    await run(SAVE_AFTER)
    expect(w.view()?.conflict).not.toBe(null)
    // The person decides: theirs is then the file's own words, with the line ends the file has.
    expect(await w.docs.keepMine(w.A, w.view()!.conflict!.disk)).toBe(true)
    expect([w.on(), w.view()?.conflict, w.kept.size]).toEqual(['a\nb\n', null, 0])
  })

  it('are kept over the version that was shown only while the file is still that one', async () => {
    // `heard`: the window knows of the later text already, and Compare still shows the one before.
    for (const heard of [true, false]) {
      const w = world()
      w.write('a.md', 'a\r\nb\n')
      const p = await w.page()
      p.type('a\nb\r\n')
      await run()
      w.write('a.md', 'a\nb\n')
      w.told('a.md')
      await run(SAVE_AFTER * 2)
      const shown = w.view()!.conflict!.disk
      w.write('a.md', 'theirs, later')
      if (heard) w.told('a.md')
      await run(SAVE_AFTER)
      const kept = w.docs.keepMine(w.A, shown)
      await run(SAVE_AFTER)
      expect(await kept).toBe(false)
      expect(w.on()).toBe('theirs, later')
      expect(w.view()).toMatchObject({ unsaved: true, said: null, text: 'a\nb\r\n', conflict: { disk: { text: 'theirs, later' } } })
      expect(w.kept.get('a.md')?.text).toBe('a\nb\r\n')
    }
  })

  it('that somebody else made all of one kind go with the next text that was typed', async () => {
    const w = world()
    w.write('a.md', 'a\r\nb\n')
    const p = await w.page()
    p.type('a\r\nb\nmine')
    w.write('a.md', 'a\nb\n')
    await run(SAVE_AFTER * 2)
    expect(w.on()).toBe('a\nb\nmine')
    expect(w.view()).toMatchObject({ unsaved: false, conflict: null })
  })

  it('are counted as the daemon counts them', () => {
    for (const [text, ends] of [['', 'lf'], ['a', 'lf'], ['a\nb\n', 'lf'], ['a\r\nb\r\n', 'crlf'], ['a\r\nb', 'crlf'], ['a\r\nb\n', 'mixed'], ['a\rb', 'lf']] as const) {
      expect(lineEnds(text), JSON.stringify(text)).toBe(ends)
    }
  })
})

it('a file made again has its line ends and its mark', () => {
  expect(whole('a\nb', { utf8: true, lineEnds: 'crlf', bom: true })).toBe('\ufeffa\r\nb')
  expect(whole('a\nb', undefined)).toBe('a\nb')
})

const reads = (w: ReturnType<typeof world>) => w.calls.filter((c) => c.method === 'files.read').length

describe('a text read ahead of its page', () => {
  it('is the one the page gets, read once', async () => {
    const w = world()
    w.docs.ahead(w.files()[3]!)
    w.docs.ahead(w.files()[3]!)
    await run()
    expect(reads(w)).toBe(1)
    expect((await w.page()).text()).toBe('one')
    expect(reads(w)).toBe(1)
    // The page is there: nothing would ask for another.
    w.docs.ahead(w.files()[3]!)
    expect(reads(w)).toBe(1)
  })

  it('is dropped when the file changes, the connection drops, the pane moves on, or no page comes', async () => {
    const undo: ((w: ReturnType<typeof world>) => unknown)[] = [
      (w) => (w.write('a.md', 'two'), w.told('a.md')),
      (w) => (w.connect(false), w.write('a.md', 'two'), w.connect(true)),
      (w) => (w.write('a.md', 'two'), w.setFiles({ 3: pane(3, 'a.md', { generation: 2 }) })),
      async (w) => (w.write('a.md', 'two'), await run(20_000)),
    ]
    for (const by of undo) {
      const w = world()
      w.docs.ahead(w.files()[3]!)
      await run()
      await by(w)
      expect((await w.page()).text(), String(by)).toBe('two')
    }
  })
})

it('a browser whose storage is slow holds no text back; a draft found late is offered then', async () => {
  let there = nothing
  const w = world({ claims: () => new Promise((r) => (there = r)) })
  w.left.set('a.md', draft())
  const opened = w.page()
  await run(500)
  const p = await opened
  expect(p.text()).toBe('one')
  there()
  await run()
  expect(p.text()).toBe('typed then')
  expect(w.view()?.conflict?.draft).toBeTruthy()

  // Typed meanwhile: the draft waits for the next window.
  const x = world({ claims: () => new Promise((r) => (there = r)) })
  x.left.set('a.md', draft())
  const second = x.page()
  await run(500)
  const q = await second
  q.type('mine')
  there()
  await run(SAVE_AFTER)
  expect(x.on()).toBe('mine')
  expect(x.left.get('a.md')?.text).toBe('typed then')
})
