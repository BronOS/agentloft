// An upload into the project, as the person sees it: what is asked about taken names, and what is said at the end.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RefusedFile, TakenName } from '@agentloft/sdk/protocol.gen.ts'
import type { Session } from '../session/session.ts'
import { Toasts } from '../ui/toast.tsx'
import type { Item, Job, Sent } from './send.ts'
import { upload, type Uploaded } from './uploads.tsx'

const way = vi.hoisted(() => ({ jobs: [] as unknown[], send: null as null | ((jobs: never, signal: AbortSignal, heard: (n: number) => void) => Promise<unknown>) }))
vi.mock('./send.ts', () => ({
  sendAll: (_c: unknown, _u: number, jobs: readonly Job[], signal: AbortSignal, heard: (n: number) => void) => {
    way.jobs = jobs.map((j) => [j.file.name, j.replace])
    return way.send!(jobs as never, signal, heard)
  },
}))

const sends = async (jobs: readonly Job[]): Promise<Map<number, Sent>> => new Map(jobs.map((j) => [j.index, { path: `docs/${j.file.name}` }]))

beforeEach(() => {
  way.jobs = []
  way.send = sends as never
})
afterEach(() => {
  cleanup()
  document.body.replaceChildren()
})

const items = (...paths: string[]): Item[] => paths.map((path) => ({ path, file: new File(['xx'], path.split('/').at(-1)!) }))
const taken = (path: string, more: Partial<TakenName> = {}): TakenName => ({ path, folder: false, replace: true, ...more })

function world(answer: { taken?: TakenName[]; refused?: RefusedFile[] } | Error = {}) {
  const calls: [string, unknown][] = []
  const clients = new Set<() => void>()
  const client = {
    call: async (method: string, params: unknown) => {
      calls.push([method, params])
      if (method !== 'files.upload') return {}
      if (answer instanceof Error) throw answer
      return { upload: 3, taken: [], refused: [], ...answer }
    },
  }
  const session = { client: client as unknown, onClient: (l: () => void) => (clients.add(l), () => void clients.delete(l)) }
  render(<Toasts />)
  const at = document.querySelectorAll('.al-toast').length
  let how: Uploaded | null = null
  const start = async (files: Item[], more = {}) => {
    await act(async () => void upload(session as unknown as Session, { project: 'p1', folder: 'docs', files }, { projectName: 'harbor', ...more }).then((h) => (how = h)))
  }
  const lose = () =>
    act(async () => {
      session.client = null
      for (const l of clients) l()
    })
  const said = () => [...document.querySelectorAll('.al-toast')].slice(at).map((t) => t.textContent)
  return { calls, start, said, lose, how: () => how }
}
const press = (name: string) => act(async () => void fireEvent.click(screen.getByRole('button', { name })))
const title = () => screen.getByRole('dialog').querySelector('h1')!.textContent

it('files with free names go up without a question', async () => {
  const w = world()
  await w.start(items('a.md', 'b.md'))
  expect(w.calls.map(([m]) => m)).toEqual(['files.upload', 'files.endUpload'])
  expect(w.calls[0]![1]).toEqual({ project: 'p1', folder: 'docs', files: [{ path: 'a.md', size: 2 }, { path: 'b.md', size: 2 }] })
  expect(way.jobs).toEqual([['a.md', false], ['b.md', false]])
  expect(w.said()).toEqual(['2 files are in docs/'])
  expect(w.how()).toEqual({ paths: ['docs/a.md', 'docs/b.md'] })
})

it('a taken name is asked about, each its own answer', async () => {
  const w = world({ taken: [taken('a.md'), taken('b.md'), taken('c.md')] })
  await w.start(items('a.md', 'b.md', 'c.md', 'd.md'))
  expect(title()).toBe('a.md is in docs/ already')
  await press('Skip')
  expect(title()).toBe('b.md is in docs/ already')
  await press('Replace')
  expect(screen.queryByRole('checkbox')).toBeNull()
  await press('Keep both')
  expect(way.jobs).toEqual([['b.md', true], ['c.md', false], ['d.md', false]])
  expect(w.how()!.paths).toEqual([null, 'docs/b.md', 'docs/c.md', 'docs/d.md'])
})

it('one answer is for the others too, but Replace never for what cannot be replaced', async () => {
  const w = world({ taken: [taken('a.md'), taken('b.md'), taken('x', { folder: true, replace: false }), taken('c.md')] })
  await w.start(items('a.md', 'b.md', 'x/1', 'x/y/2', 'c.md'))
  await act(async () => void fireEvent.click(screen.getByRole('checkbox', { name: 'The same for the other 3' })))
  await press('Replace')
  expect(title()).toBe('x is in docs/ already')
  expect(screen.queryByRole('button', { name: 'Replace' })).toBeNull()
  await press('Skip')
  expect(way.jobs).toEqual([['a.md', true], ['b.md', true], ['c.md', true]])
  expect(w.how()!.paths).toEqual(['docs/a.md', 'docs/b.md', null, null, 'docs/c.md'])
})

it('a question closed without an answer ends it, and nothing went', async () => {
  const w = world({ taken: [taken('a.md')] })
  await w.start(items('a.md'))
  await press('Close')
  await vi.waitFor(() => expect(w.how()).toEqual({ paths: [null], cancelled: true }))
  expect(way.jobs).toEqual([])
  expect(w.calls.at(-1)![0]).toBe('files.endUpload')
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('git’s own folder stays here, and too many files are refused before anything is asked', async () => {
  const w = world()
  await w.start(items('repo/.git/config', 'repo/a.md', 'repo/.GIT/x'))
  expect(way.jobs).toEqual([['a.md', false]])
  expect(w.how()!.paths).toEqual([null, 'docs/a.md', null])
  const n = w.calls.length
  await w.start(items(...Array.from({ length: 101 }, (_, i) => `${i}`)))
  await w.start(items('.git/config'))
  expect(w.calls).toHaveLength(n)
  expect(w.said().slice(1)).toEqual([
    'Up to 100 files go up at once, and there are 101. Upload a smaller folder, or pack it into an archive first.',
    'Nothing was uploaded: a .git folder is git’s alone',
  ])
})

it('what did not go is named with its reason, and so is how many did', async () => {
  const w = world({ refused: [{ file: 0, why: 'a file uploads up to 2 GB' }] })
  await w.start(items('big.iso', 'a.md', 'b.md'))
  expect(w.said()).toEqual(['big.iso was not uploaded: a file uploads up to 2 GB. 2 other files are in docs/.'])
  const no = world(new Error('refused: the disk is nearly full'))
  await no.start(items('a.md'))
  expect(no.said().at(-1)).toBe('a.md did not go up: the disk is nearly full')
  expect(no.how()!.error).toMatchObject({ message: 'the disk is nearly full' })
})

const waits = (_: unknown, signal: AbortSignal, heard: (n: number) => void) => (heard(1), new Promise((r) => signal.addEventListener('abort', () => r(new Map()))))
it('Cancel says that nothing is left only once the daemon has said so; a lost connection is told', async () => {
  way.send = waits as never
  const w = world()
  await w.start(items('a.md'))
  await act(() => new Promise((r) => setTimeout(r, 700)))
  const bar = screen.getByRole('progressbar', { name: 'Uploading a.md to docs/' }) as HTMLProgressElement
  expect([bar.value, bar.max]).toEqual([1, 2])
  await press('Cancel: Uploading a.md to docs/')
  expect(w.said()).toEqual(['Upload cancelled. Nothing half done is left.'])
  expect(w.calls.at(-1)).toEqual(['files.endUpload', { upload: 3 }])
  expect(w.how()).toEqual({ paths: [null], cancelled: true })
  const l = world()
  await l.start(items('a.md'))
  await l.lose()
  expect(l.said().at(-1)).toBe('a.md did not go up: the connection to agentloft ended')
})

it('a page without the person’s click is asked about first', async () => {
  const w = world()
  await w.start(items('a.md'), { asks: 'Files' })
  expect(title()).toBe('Files wants to upload a.md')
  expect(w.calls).toEqual([])
  await press('Cancel')
  expect(w.how()).toEqual({ paths: [null], cancelled: true })
  await w.start(items('a.md'), { asks: 'Files' })
  await press('Upload')
  expect(way.jobs).toEqual([['a.md', false]])
})
