// Drafts without a storage that works. What a real one does with them is in e2e/files-typing.spec.ts, in both engines.

import { describe, expect, it, vi } from 'vitest'
import { openDrafts, renamed, type Draft, type Move, type Row } from './drafts.ts'

const D: Draft = { project: 'p1', path: 'a.md', text: 'mine', revision: 'v1', lineEnds: 'lf', bom: false, time: 1 }

it.each([
  ['none at all', () => undefined],
  ['one the browser refuses', () => { throw new Error('SecurityError') }],
])('%s: a draft is not kept, and says so', async (_, storage) => {
  const d = openDrafts({ storage, channel: () => null })
  expect(await d.put(D)).toBe(false)
  expect(await d.claim({ project: 'p1', path: 'a.md' })).toBe(null)
  await d.remove('p1', 'a.md')
  await d.leave(D)
})

it('one that never answers holds nothing up for good', async () => {
  vi.useFakeTimers()
  const d = openDrafts({ storage: () => ({ open: () => new EventTarget() }) as unknown as IDBFactory, channel: () => null })
  const put = d.put(D)
  await vi.advanceTimersByTimeAsync(3000)
  expect(await put).toBe(false)
  vi.useRealTimers()
})

const row = (path: string, file: number, window: string, text: string): Row => ({ ...D, path, file, generation: 1, window, text })
const to = (was: string, path: string, file: number): Move => ({ was, path, file, generation: 1 })
/** The rows as the storage has them then, one for each name and window. `open`: the files with a pane. */
function after(all: Row[], moves: Move[], open: number[] = []) {
  const { gone, put } = renamed(all, moves, 'me', (d) => open.includes(d.file!))
  const rows = new Map([...all.filter((r) => !gone.includes(r)), ...put].map((r) => [`${r.path} ${r.window}`, r]))
  return [...rows.values()].map((r) => `${r.path} ${['me', 'other'].includes(r.window) ? r.window : 'nobody'}: ${r.text}`).toSorted()
}

describe('files get other names', () => {
  it('the draft of each window goes along', () => {
    const all = [row('a.md', 1, 'me', 'mine'), row('a.md', 1, 'other', 'theirs'), row('b.md', 2, 'me', 'b')]
    expect(after(all, [to('a.md', 'c.md', 1)])).toEqual(['b.md me: b', 'c.md me: mine', 'c.md other: theirs'])
    // Another window has written it under the new name already.
    expect(after([row('a.md', 1, 'other', 'old'), row('c.md', 1, 'other', 'new')], [to('a.md', 'c.md', 1)])).toEqual(['c.md other: new'])
  })

  it('what the same window typed in another file that had the name stays', () => {
    const all = [row('a.md', 1, 'other', 'a'), row('b.md', 2, 'other', 'the only copy of b')]
    expect(after(all, [to('a.md', 'b.md', 1)])).toEqual(['b.md nobody: the only copy of b', 'b.md other: a'])
  })

  it('two change names', () => {
    const all = [row('a.md', 1, 'me', 'a'), row('b.md', 2, 'me', 'b')]
    expect(after(all, [to('a.md', 'b.md', 1), to('b.md', 'a.md', 2)], [1, 2])).toEqual(['a.md me: b', 'b.md me: a'])
  })

  it('this window’s goes along from a pane that is gone, and not from one of another file', () => {
    expect(after([row('a.md', 7, 'me', 'a')], [to('a.md', 'b.md', 1)])).toEqual(['b.md me: a'])
    expect(after([row('a.md', 7, 'me', 'a')], [to('a.md', 'b.md', 1)], [7])).toEqual(['a.md me: a'])
  })
})
