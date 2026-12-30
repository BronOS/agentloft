// An upload into the project, as the person sees it: what is asked about taken names, and what is said at the end.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PlacedFile, RefusedFile, TakenName } from '@agentloft/sdk/protocol.gen.ts'
import type { Session } from '../session/session.ts'
import { ARM_MS } from '../ui/armed.tsx'
import { Toasts } from '../ui/toast.tsx'
import type { Item, Job, Sending } from './send.ts'
import { drop, upload, type Uploaded } from './uploads.tsx'

/** The app's own window on this computer: where each dropped file is. */
const app = vi.hoisted(() => ({ bridge: undefined as undefined | { pathOf: (f: File) => string } }))
vi.mock('@agentloft/sdk/bridge.ts', async (own) => ({
  ...(await own<object>()),
  get bridge() {
    return app.bridge
  },
}))

const way = vi.hoisted(() => ({ jobs: [] as unknown[], send: null as null | ((jobs: never, signal: AbortSignal, heard: (n: number) => void) => Promise<unknown>) }))
vi.mock('./send.ts', async (own) => ({
  ...(await own<object>()),
  sendAll: (_c: unknown, _u: number, jobs: readonly Job[], signal: AbortSignal, heard: (n: number) => void) => {
    way.jobs = jobs.map((j) => [j.file.name, j.replace])
    return way.send!(jobs as never, signal, heard)
  },
}))

const sends = async (jobs: readonly Job[]): Promise<Sending> => ({ sent: new Map(jobs.map((j) => [j.index, { path: `docs/${j.file.name}` }])), over: null })

beforeEach(() => {
  way.jobs = []
  way.send = sends as never
})
afterEach(() => {
  cleanup()
  app.bridge = undefined
  document.body.replaceChildren()
})

const items = (...paths: string[]): Item[] => paths.map((path) => ({ path, file: new File(['xx'], path.split('/').at(-1)!) }))
const taken = (file: number, path: string, more: Partial<TakenName> = {}): TakenName => ({ files: [file], path, folder: false, replace: true, ...more })

/** `placed`: what the daemon says is in its place when the upload ends. */
function world(answer: { taken?: TakenName[]; refused?: RefusedFile[] } | Error = {}, placed: PlacedFile[] = []) {
  const calls: [string, unknown][] = []
  const clients = new Set<() => void>()
  const client = {
    call: async (method: string, params: unknown) => {
      calls.push([method, params])
      if (session.client === null) throw new Error('closed: the connection ended')
      if (method !== 'files.upload') return { files: placed }
      if (answer instanceof Error) throw answer
      return { upload: 3, taken: [], refused: [], ...answer }
    },
  }
  const session: { client: unknown; onClient: (l: () => void) => () => void } = { client, onClient: (l: () => void) => (clients.add(l), () => void clients.delete(l)) }
  render(<Toasts />)
  const said = toasts()
  let how: Uploaded | null = null
  const start = async (files: Item[], more = {}) => {
    await act(async () => void upload(session as unknown as Session, { project: 'p1', folder: 'docs', files }, { projectName: 'harbor', ...more }).then((h) => (how = h)))
  }
  const lose = () =>
    act(async () => {
      session.client = null
      for (const l of clients) l()
    })
  return { calls, start, said, lose, how: () => how }
}
/** The one said last. */
const lastSaid = () => [...document.querySelectorAll('.al-toast')].at(-1)?.textContent
/** What is said from now on. What earlier tests said is there too, and goes by the clock. */
const toasts = () => {
  const before = new Set(document.querySelectorAll('.al-toast'))
  return () => [...document.querySelectorAll('.al-toast')].filter((t) => !before.has(t)).map((t) => t.textContent)
}
const noop = () => {}
const press = async (name: string) => {
  const button = screen.getByRole<HTMLButtonElement>('button', { name })
  // Replace takes no click in its first second.
  while (button.disabled) await act(() => new Promise((r) => setTimeout(r, 50)))
  await act(async () => void fireEvent.click(button))
}
const all = (n: number) => act(async () => void fireEvent.click(screen.getByRole('checkbox', { name: `The same for the other ${n}` })))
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
  const w = world({ taken: [taken(0, 'a.md'), taken(1, 'b.md'), taken(2, 'c.md')] })
  await w.start(items('a.md', 'b.md', 'c.md', 'd.md'))
  expect(title()).toBe('a.md is in docs/ already')
  await press('Skip')
  expect(title()).toBe('b.md is in docs/ already')
  // The second click of two on Skip writes over nothing.
  fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
  expect([screen.getByRole<HTMLButtonElement>('button', { name: 'Replace' }).disabled, title()]).toEqual([true, 'b.md is in docs/ already'])
  await press('Replace')
  expect(screen.queryByRole('checkbox')).toBeNull()
  await press('Keep both')
  expect(way.jobs).toEqual([['b.md', true], ['c.md', false], ['d.md', false]])
  expect(w.how()!.paths).toEqual([null, 'docs/b.md', 'docs/c.md', 'docs/d.md'])
})

it('one answer is for the others too, but Replace never for what cannot be replaced', async () => {
  const w = world({ taken: [taken(0, 'a.md'), taken(1, 'b.md'), taken(2, 'x', { files: [2, 3], folder: true, replace: false }), taken(4, 'c.md')] })
  await w.start(items('a.md', 'b.md', 'x/1', 'x/y/2', 'c.md'))
  await act(async () => void fireEvent.click(screen.getByRole('checkbox', { name: 'The same for the other 3' })))
  await press('Replace')
  expect(title()).toBe('x is in docs/ already')
  expect(screen.queryByRole('button', { name: 'Replace' })).toBeNull()
  await press('Skip')
  expect(way.jobs).toEqual([['a.md', true], ['b.md', true], ['c.md', true]])
  expect(w.how()!.paths).toEqual(['docs/a.md', 'docs/b.md', null, null, 'docs/c.md'])
})

it('an answer for what cannot be replaced leaves the one for the others, and each counts its own', async () => {
  const folder = (n: number, path: string) => taken(n, path, { folder: true, replace: false })
  const w = world({ taken: [taken(0, 'a.md'), folder(1, 'x'), folder(2, 'y'), taken(3, 'b.md'), folder(4, 'z')] })
  await w.start(items('a.md', 'x/1', 'y/1', 'b.md', 'z/1'))
  await all(4)
  await press('Replace')
  expect(title()).toBe('x is in docs/ already')
  await all(2)
  await press('Skip')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(way.jobs).toEqual([['a.md', true], ['b.md', true]])
})

it('two thousand taken names are one question, and the line stays short', async () => {
  const names = Array.from({ length: 2000 }, (_, i) => `f${i}`)
  way.send = waits as never
  const w = world({ taken: names.map((name, i) => taken(i, name)) })
  await w.start(items(...names))
  await act(async () => void fireEvent.click(screen.getByRole('checkbox', { name: 'The same for the other 1,999' })))
  await press('Replace')
  expect([way.jobs.length, way.jobs.at(-1)]).toEqual([2000, ['f1999', true]])
  await act(() => new Promise((r) => setTimeout(r, 700)))
  await press('Cancel: Uploading 2,000 files to docs/')
  expect(w.said()).toEqual(['Upload cancelled. Nothing half done is left.'])
})

it('names longer than one message to the daemon are refused in words, and the connection stays', async () => {
  const w = world()
  const deep = `${'d'.repeat(200)}/`.repeat(3)
  await w.start(items(...Array.from({ length: 2000 }, (_, i) => `${deep}${i}`)))
  expect(w.calls).toEqual([])
  expect(w.said()).toEqual(['2,000 files did not go up: their names are too long together. Upload the folders one by one'])
})

it('the answer is for the very file, whatever its name became on the disk', async () => {
  // A joiner, as in a family emoji: the daemon calls these `a_b.txt` and `d_`.
  const files = items('a\u200db.txt', 'free', 'd\u200c/x', 'd\u200c/y/z', 'c\u200dd.txt')
  const names = [taken(0, 'a_b.txt'), taken(2, 'd_', { files: [2, 3], folder: true, replace: false }), taken(4, 'c_d.txt')]
  const w = world({ taken: names })
  await w.start(files)
  expect(title()).toBe('a_b.txt is in docs/ already')
  await press('Replace')
  expect(title()).toBe('d_ is in docs/ already')
  await press('Skip')
  await press('Skip')
  expect(way.jobs).toEqual([['a\u200db.txt', true], ['free', false]])
})

it('a file of 4 GB and more is told as too big, not as a number the daemon cannot read', async () => {
  const w = world({ refused: [{ file: 0, why: 'a file uploads up to 2 GB' }] })
  const files = items('movie.mkv', 'a.md')
  Object.defineProperty(files[0]!.file, 'size', { value: 5 * 2 ** 30 })
  await w.start(files)
  expect(w.calls[0]![1]).toMatchObject({ files: [{ path: 'movie.mkv', size: 2 ** 32 - 1 }, { path: 'a.md', size: 2 }] })
  expect(w.said()).toEqual(['movie.mkv was not uploaded: a file uploads up to 2 GB. a.md is in docs/.'])
})

it('a question that goes with the connection is not the person’s answer', async () => {
  const w = world({ taken: [taken(0, 'a.md')] })
  await w.start(items('a.md'))
  expect(title()).toBe('a.md is in docs/ already')
  await w.lose()
  await vi.waitFor(() => expect(w.said()).toEqual(['a.md did not go up: the connection to agentloft ended']))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(w.how()).toMatchObject({ paths: [null], error: { message: 'the connection to agentloft ended' } })
  expect(w.how()!.cancelled).toBeUndefined()
})

it('a question closed without an answer ends it, and nothing went', async () => {
  const w = world({ taken: [taken(0, 'a.md')] })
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
  await w.start(items(...Array.from({ length: 2001 }, (_, i) => `${i}`)))
  await w.start(items('.git/config'))
  expect(w.calls).toHaveLength(n)
  expect(w.said().slice(1)).toEqual([
    'Up to 2,000 files go up at once, and there are 2,001. Upload a smaller folder, or pack it into an archive first.',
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

it('what ends the upload half way says how many did not go up, and what did', async () => {
  way.send = (async (jobs: readonly Job[]) => ({ sent: new Map(jobs.slice(0, 2).map((j) => [j.index, { path: `docs/${j.file.name}` }])), over: new Error('the disk is nearly full') })) as never
  // The answer to the third one's last piece was cut off: the daemon knows that it is there.
  const w = world({ refused: [{ file: 0, why: 'a file uploads up to 2 GB' }] }, [{ file: 1, path: 'docs/a' }, { file: 2, path: 'docs/b' }, { file: 3, path: 'docs/c (2)' }])
  await w.start(items('big', 'a', 'b', 'c', 'd', 'e'))
  expect(w.said()).toEqual(['3 files did not go up: the disk is nearly full. 3 other files are in docs/.'])
  expect(w.how()).toEqual({ paths: [null, 'docs/a', 'docs/b', 'docs/c (2)', null, null] })
  expect(w.calls.filter(([m]) => m === 'files.endUpload')).toHaveLength(1)
  way.send = (async () => ({ sent: new Map(), over: new Error('the upload ended') })) as never
  const none = world()
  await none.start(items('a', 'b'))
  expect(none.said().at(-1)).toBe('2 files did not go up: the upload ended')
  expect(none.how()).toEqual({ paths: [null, null], error: { code: 'failed', message: 'the upload ended' } })
})

const waits = (_: unknown, signal: AbortSignal, heard: (n: number) => void) =>
  (heard(1), new Promise((r) => signal.addEventListener('abort', () => r({ sent: new Map(), over: null }))))

it('Cancel names a file that was put in its place in that moment', async () => {
  way.send = waits as never
  const w = world({}, [{ file: 1, path: 'docs/plan.md' }])
  await w.start(items('a.md', 'plan.md'))
  await act(() => new Promise((r) => setTimeout(r, 700)))
  await press('Cancel: Uploading 2 files to docs/')
  expect(w.said()).toEqual(['Upload cancelled. plan.md is in docs/ already.'])
  expect(w.how()).toEqual({ paths: [null, 'docs/plan.md'], cancelled: true })
})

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
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await w.start(items('a.md'), { asks: 'Files' })
    // Its yes waits a second: it may come where another question's was pressed just now.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))
    expect(way.jobs).toEqual([])
    await act(() => vi.advanceTimersByTimeAsync(ARM_MS))
  } finally {
    vi.useRealTimers()
  }
  await press('Upload')
  expect(way.jobs).toEqual([['a.md', false]])
})

it('what a page asks for by itself is refused to the page alone: the person hears nothing', async () => {
  const w = world()
  await w.start(items('.git/config'), { asks: 'Files' })
  expect(w.how()).toMatchObject({ paths: [null], error: { code: 'refused', reason: 'denied' } })
  await w.start(items(...Array.from({ length: 2001 }, (_, i) => `${i}`)), { asks: 'Files' })
  expect(w.how()).toMatchObject({ error: { code: 'limited', reason: 'tooBig' } })
  expect(w.calls).toEqual([])
  expect(w.said()).toEqual([])
  expect(screen.queryByRole('dialog')).toBeNull()
})

// ── Dropped ──

/** The daemon's side of a copy: `tell` is its word on how it goes. */
function copies(begun: { files: string[]; taken?: TakenName[]; refused?: RefusedFile[]; leftOut?: number }, placed: PlacedFile[] | Error, looks?: Promise<void>) {
  const calls: [string, unknown][] = []
  const hears = new Set<(d: unknown) => void>()
  const client = {
    on: (_: string, f: (d: unknown) => void) => (hears.add(f), () => void hears.delete(f)),
    call: async (method: string, params: unknown) => {
      calls.push([method, params])
      if (method === 'files.copy') await looks
      if (method === 'files.endUpload' && placed instanceof Error) throw placed
      if (method === 'files.copy') return { upload: 3, taken: [], refused: [], leftOut: 0, sizes: begun.files.map(() => 2), ...begun }
      return method === 'files.endUpload' ? { files: placed } : {}
    },
  }
  const session = { client, onClient: () => () => {} } as unknown as Session
  render(<Toasts />)
  const said = toasts()
  let how: Uploaded | null = null
  const start = async (names: string[], more = {}) => {
    const tops = names.map((name) => ({ file: new File([], name), entry: null }))
    await act(async () => void drop(session, { project: 'p1', folder: 'docs', tops }, { projectName: 'harbor', ...more }).then((h) => (how = h)))
  }
  const tell = (d: object) => act(async () => hears.forEach((f) => f({ upload: 3, sent: 0, total: 4, done: false, failed: [], ...d })))
  return { calls, start, tell, how: () => how, said }
}
const onDisk = () => (app.bridge = { pathOf: (f) => `/Users/dana/Desktop/${f.name}` })

it('in the app here a drop is copied by the daemon from where it is, and the question about taken names is the same', async () => {
  onDisk()
  const w = copies({ files: ['a.md', 'site/i.html', 'site/b.css'], taken: [taken(0, 'a.md'), taken(1, 'site/i.html')], leftOut: 2 }, [{ file: 1, path: 'docs/site/i.html' }, { file: 2, path: 'docs/site/b.css' }])
  await w.start(['a.md', 'site'])
  expect(w.calls).toEqual([['files.copy', { project: 'p1', folder: 'docs', paths: ['/Users/dana/Desktop/a.md', '/Users/dana/Desktop/site'] }]])
  await press('Skip')
  await press('Replace')
  expect(w.calls[1]).toEqual(['files.startCopy', { upload: 3, skip: [0], replace: [1] }])
  await act(() => new Promise((r) => setTimeout(r, 700)))
  await w.tell({ upload: 4, sent: 3, done: true })
  await w.tell({ sent: 2 })
  const bar = screen.getByRole('progressbar', { name: 'Copying 3 files to docs/' }) as HTMLProgressElement
  expect([bar.value, bar.max]).toEqual([2, 4])
  await w.tell({ sent: 4, done: true })
  expect(w.said()).toEqual(['2 files are in docs/, without 2 links or files that could not be copied'])
  expect(w.how()).toEqual({ paths: [null, 'docs/site/i.html', 'docs/site/b.css'] })
})

it('a copy that is cancelled names what is there already, and one file that failed is told with its reason', async () => {
  onDisk()
  const w = copies({ files: ['a.md', 'b.md'] }, [{ file: 0, path: 'docs/a.md' }])
  await w.start(['a.md', 'b.md'])
  await act(() => new Promise((r) => setTimeout(r, 700)))
  await press('Cancel: Copying 2 files to docs/')
  expect(w.said()).toEqual(['Copy cancelled. a.md is in docs/ already.'])
  const f = copies({ files: ['a.md', 'b.md'], leftOut: 1 }, [{ file: 0, path: 'docs/a.md' }])
  await f.start(['a.md', 'b.md'])
  await f.tell({ done: true, failed: [{ file: 1, why: 'it is not there any more' }] })
  expect(f.said().at(-1)).toBe('b.md was not copied: it is not there any more. a.md is in docs/, without one link or file that could not be copied.')
})

it('so many files, or such long paths, that the daemon would not take them are refused in words, and nothing is sent', async () => {
  onDisk()
  const w = copies({ files: [] }, [])
  await w.start(Array.from({ length: 12_000 }, (_, i) => `${i}.jpg`))
  expect(w.said().at(-1)).toBe('Up to 2,000 files are copied at once, and there are 12,000. Drop fewer of them, or pack them into an archive first.')
  expect(w.how()).toMatchObject({ error: { reason: 'tooBig' } })
  await w.start(Array.from({ length: 2000 }, (_, i) => `${'d'.repeat(600)}${i}`))
  expect(w.said().at(-1)).toBe('2,000 items could not be copied: their names are too long together. Drop the folder they are in')
  expect(w.calls).toEqual([])
})

it('while the daemon still looks at what was dropped there is a line, and Cancel ends it at once', async () => {
  onDisk()
  let looked = noop
  const w = copies({ files: ['big/a'] }, [], new Promise((r) => (looked = r)))
  await w.start(['big'])
  expect(screen.queryByRole('button', { name: 'Cancel: Copying big to docs/' })).toBeNull()
  await act(() => new Promise((r) => setTimeout(r, 700)))
  await press('Cancel: Copying big to docs/')
  expect(lastSaid()).toBe('Copy cancelled. Nothing half done is left.')
  expect(w.how()).toEqual({ paths: [], cancelled: true })
  // What it finds then is for nobody.
  await act(async () => looked())
  expect(w.calls.map(([m]) => m)).toEqual(['files.copy', 'files.endUpload'])
})

it('a copy whose end the daemon does not tell is not passed over in silence', async () => {
  onDisk()
  const w = copies({ files: ['a.md', 'b.md'] }, new Error('timeout'))
  await w.start(['a.md', 'b.md'])
  await w.tell({ sent: 4, done: true })
  expect(w.said()).toEqual(['Copying 2 files to docs/ ended, but agentloft did not say which files are there. Look in docs/'])
  expect(w.how()).toMatchObject({ paths: [null, null], error: { code: 'timeout' } })
})

/** An entry as a browser has it: a folder is `[name, what is in it]`, null a file that cannot be read. */
type Tree = string | null | readonly [string, readonly Tree[]]
const entryOf = (t: Tree): FileSystemEntry => {
  if (t === null || typeof t === 'string')
    return { isFile: true, isDirectory: false, name: t ?? 'gone', file: (yes: (f: File) => void, no: () => void) => (t === null ? no() : yes(new File(['xx'], t))) } as never
  // A hundred at a time, as Chrome has it.
  const createReader = () => {
    const left = t[1].map(entryOf)
    return { readEntries: (yes: (e: FileSystemEntry[]) => void) => yes(left.splice(0, 100)) }
  }
  return { isFile: false, isDirectory: true, name: t[0], createReader } as never
}
async function dropped(...tops: Tree[]) {
  const w = world()
  const session = { client: { call: async (m: string, p: unknown) => (w.calls.push([m, p]), m === 'files.upload' ? { upload: 3, taken: [], refused: [] } : { files: [] }) }, onClient: () => () => {} } as unknown as Session
  const from = tops.map((t) => ({ file: new File(['xx'], t === null ? 'gone' : typeof t === 'string' ? t : t[0]), entry: entryOf(t) }))
  await act(async () => void (await drop(session, { project: 'p1', folder: 'docs', tops: from }, { projectName: 'harbor' })))
  const [method, params] = w.calls[0] ?? []
  return { method, paths: (params as { files: { path: string }[] } | undefined)?.files.map((f) => f.path), said: w.said().at(-1) }
}

it('in a browser every file in what was dropped goes up, without .git, and what cannot be read is told', async () => {
  const many = Array.from({ length: 250 }, (_, i) => `${i}.txt`)
  const d = await dropped('a.md', ['site', ['i.html', ['css', ['a.css']], ['.git', ['config']], null, ['empty', []]]], ['many', many])
  expect(d.paths).toEqual(['a.md', 'site/i.html', 'site/css/a.css', ...many.map((m) => `many/${m}`)])
  expect(d.said).toBe('253 files are in docs/, without one link or file that could not be uploaded')
  expect(await dropped(['nothing', []])).toEqual({ method: undefined, paths: undefined, said: 'Nothing was uploaded: there are no files in it' })
  const more = await dropped(['big', Array.from({ length: 5000 }, (_, i) => `${i}`)])
  expect([more.method, more.said]).toEqual([undefined, 'Up to 2,000 files go up at once, and there are more. Upload a smaller folder, or pack it into an archive first.'])
})

it('while the browser still hands out a dropped folder there is a line, and Cancel ends it: nothing goes', async () => {
  const w = world()
  const session = { client: { call: async (m: string) => (w.calls.push([m, null]), {}) }, onClient: () => () => {} } as unknown as Session
  let more: (e: FileSystemEntry[]) => void = noop
  let asked = 0
  const big = { isFile: false, isDirectory: true, name: 'big', createReader: () => ({ readEntries: (yes: typeof more) => void (asked++, (more = yes)) }) } as never
  let how: Uploaded | null = null
  await act(async () => void drop(session, { project: 'p1', folder: 'docs', tops: [{ file: new File([], 'big'), entry: big }] }, { projectName: 'harbor' }).then((h) => (how = h)))
  await act(() => new Promise((r) => setTimeout(r, 700)))
  await press('Cancel: Uploading big to docs/')
  await act(async () => more([entryOf('a')]))
  await vi.waitFor(() => expect(how).toEqual({ paths: [], cancelled: true }))
  expect([w.calls, asked, lastSaid()]).toEqual([[], 1, 'Upload cancelled. Nothing half done is left.'])
  expect(screen.queryByRole('button', { name: /^Cancel/ })).toBeNull()
})

it('Cancel ends it at once also while the browser waits for a disk that does not answer', async () => {
  const w = world()
  const session = { client: { call: async (m: string) => (w.calls.push([m, null]), {}) }, onClient: () => () => {} } as unknown as Session
  const stuck = { isFile: false, isDirectory: true, name: 'far', createReader: () => ({ readEntries: noop }) } as never
  let how: Uploaded | null = null
  await act(async () => void drop(session, { project: 'p1', folder: 'docs', tops: [{ file: new File([], 'far'), entry: stuck }] }, { projectName: 'harbor' }).then((h) => (how = h)))
  await act(() => new Promise((r) => setTimeout(r, 700)))
  await press('Cancel: Uploading far to docs/')
  await vi.waitFor(() => expect(how).toEqual({ paths: [], cancelled: true }))
  expect([w.calls, lastSaid()]).toEqual([[], 'Upload cancelled. Nothing half done is left.'])
  expect(screen.queryByRole('button', { name: /^Cancel/ })).toBeNull()
})

it('in the app what is on no disk, as a picture out of a web page, goes up', async () => {
  app.bridge = { pathOf: () => '' }
  expect(await dropped('a.png')).toEqual({ method: 'files.upload', paths: ['a.png'], said: 'a.png is in docs/' })
})
