// Drafts without a storage that works. What a real one does with them is in e2e/files-typing.spec.ts, in both engines.

import { expect, it, vi } from 'vitest'
import { openDrafts, type Draft } from './drafts.ts'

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
