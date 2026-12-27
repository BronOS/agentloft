// How a download goes, as the window tells it: nothing for one that is over at once, a line with Cancel for one that takes
// a moment, and why when it fails. The browser's part is a click on a link; e2e has the real one.

import type { DownloadData } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Session } from '../session/session.ts'
import { Toasts } from '../ui/toast.tsx'
import { download } from './downloads.tsx'
import { held } from './held.ts'

const app = vi.hoisted(() => ({ remote: null as object | null }))
vi.mock('@agentloft/sdk/bridge.ts', () => ({
  bridge: null,
  get remoteWindow() {
    return app.remote
  },
}))

const clicked: string[] = []
const nothing = () => {}
beforeEach(() => {
  vi.useFakeTimers()
  clicked.length = 0
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(`${this.getAttribute('href')} ${this.hasAttribute('download')}`)
  })
})
afterEach(() => {
  act(() => void vi.runAllTimers())
  cleanup()
  vi.useRealTimers()
  app.remote = null
  held.settled = null
  vi.restoreAllMocks()
})

function world(answer: (path: string) => Promise<unknown> = async (path) => ({ download: 7, token: 'T', name: 'docs.zip', path })) {
  const calls: unknown[] = []
  const heard = new Set<(d: DownloadData) => void>()
  const clients = new Set<() => void>()
  const client = {
    call: (method: string, params: { path: string }) => {
      calls.push([method, params])
      return method === 'files.download' ? answer(params.path) : Promise.resolve({})
    },
    on: (_: string, l: (d: DownloadData) => void) => (heard.add(l), () => void heard.delete(l)),
  }
  const session = { client: client as unknown, onClient: (l: () => void) => (clients.add(l), () => void clients.delete(l)) }
  render(<Toasts />)
  const say = (d: Partial<DownloadData>) => act(async () => heard.forEach((l) => l({ download: 7, state: 'running', sent: 0, total: 2048, leftOut: 0, ...d })))
  const lose = () =>
    act(async () => {
      session.client = null
      for (const l of clients) l()
    })
  const back = () => act(async () => void (session.client = client))
  const start = (pressed?: number, path = 'a/docs') => act(async () => void download(session as unknown as Session, 'p1', path, pressed))
  return { calls, heard, say, lose, back, start }
}
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
const said = () => document.querySelector('.toasts')!.textContent

it('one that is over at once says nothing: the browser shows it', async () => {
  const w = world()
  await w.start()
  expect(w.calls).toEqual([['files.download', { project: 'p1', path: 'a/docs' }]])
  expect(clicked).toEqual(['/d/T true'])
  await w.say({})
  await w.say({ state: 'done' })
  await wait(1000)
  expect(said()).toBe('')
  expect(w.heard.size).toBe(0)
})

it('one that takes a moment has a line that moves, and ends in words', async () => {
  const w = world()
  await w.start()
  await w.say({})
  await wait(700)
  await w.say({ download: 8, sent: 1 })
  await w.say({ sent: 1024 })
  const bar = screen.getByRole('progressbar', { name: 'Downloading docs.zip' }) as HTMLProgressElement
  expect([bar.value, bar.max]).toEqual([1024, 2048])
  expect(screen.getByText('1 KB of 2 KB')).toBeTruthy()
  await w.say({ state: 'done', sent: 2048 })
  expect(screen.queryByRole('progressbar')).toBeNull()
  expect(said()).toBe('docs.zip is downloaded')
})

it('what is left out of a folder is said, however quick it was', async () => {
  const w = world()
  await w.start()
  await w.say({ state: 'done', leftOut: 3 })
  expect(said()).toBe('docs.zip is without 3 links or files that could not be put in')
})

it('Cancel ends it at the daemon; ended in the browser, there is nothing to say', async () => {
  const w = world()
  await w.start()
  await w.say({})
  await wait(700)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel: Downloading docs.zip' }))
  expect(w.calls.at(-1)).toEqual(['files.cancelDownload', { download: 7 }])
  await w.say({ state: 'cancelled' })
  expect(said()).toBe('The download of docs.zip is cancelled')
  await wait(10_000)
  await w.start()
  await w.say({ state: 'cancelled' })
  expect(said()).toBe('')
})

it('a big folder is counted first, and may be cancelled then too', async () => {
  const ready: ((got: unknown) => void)[] = []
  const w = world(() => new Promise((resolve) => void ready.push(resolve)))
  await w.start()
  await wait(700)
  expect(said()).toBe('Preparing docs')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel: Preparing docs' }))
  await act(async () => {})
  expect(said(), 'at once, and not when the daemon is done').toBe('')
  await act(async () => ready[0]!({ download: 7, token: 'T', name: 'docs.zip', path: 'a/docs' }))
  expect(w.calls.at(-1)).toEqual(['files.cancelDownload', { download: 7 }])
  expect([clicked, said()]).toEqual([[], ''])
})

it('one cancelled while it is counted says nothing of what the daemon says later', async () => {
  let no: (why: Error) => void = nothing
  const w = world(() => new Promise((_, reject) => void (no = reject)))
  await w.start()
  await wait(700)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel: Preparing docs' }))
  await act(async () => no(new Error('a folder downloads up to 2 GB')))
  await wait(1000)
  expect(said()).toBe('')
})

it('what is typed there is saved first, and one that would be without it is not downloaded', async () => {
  let done: (left: string[]) => void = nothing
  const asked: string[] = []
  held.settled = (project, path) => (asked.push(`${project} ${path}`), new Promise((r) => void (done = r)))
  const w = world()
  await w.start(undefined, 'a/notes.md')
  expect([asked, w.calls], 'the save goes first').toEqual([['p1 a/notes.md'], []])
  await act(async () => done([]))
  expect(clicked).toEqual(['/d/T true'])
  await w.say({ state: 'done' })
  for (const [path, left, words] of [
    ['a/notes.md', ['a/notes.md'], 'notes.md did not download: what you typed in it is not saved, and the download would be without it. Look at the file first.'],
    ['a', ['a/b/x.md'], 'a did not download: what you typed in x.md is not saved, and the download would be without it. Look at the file first.'],
    ['a', ['a/x.md', 'a/y.md', 'a/z.md'], 'a did not download: what you typed in x.md and 2 more is not saved, and the download would be without it. Look at the file first.'],
  ] as const) {
    await w.start(undefined, path)
    await act(async () => done([...left]))
    expect(said()).toBe(words)
    await wait(10_000)
  }
  expect([w.calls.length, clicked.length]).toEqual([1, 1])
})

it('what is typed in the file a link leads to counts as well', async () => {
  let unsaved: string[] = []
  const asked: string[] = []
  held.settled = async (_, path) => (asked.push(path), path === 'notes.md' ? unsaved : [])
  let n = 0
  const w = world(async () => ({ download: ++n, token: `T${n}`, name: 'notes.md', path: 'notes.md' }))
  await w.start(undefined, 'alias.md')
  expect(asked).toEqual(['alias.md', 'notes.md'])
  // The first one may have read the text from before it was saved.
  expect(w.calls).toEqual([
    ['files.download', { project: 'p1', path: 'alias.md' }],
    ['files.cancelDownload', { download: 1 }],
    ['files.download', { project: 'p1', path: 'notes.md' }],
  ])
  expect(clicked).toEqual(['/d/T2 true'])
  await w.say({ download: 2, state: 'done' })
  unsaved = ['notes.md']
  await w.start(undefined, 'alias.md')
  expect(clicked).toHaveLength(1)
  expect(said()).toContain('what you typed in it is not saved')
})

it('says why when it fails, when the connection ends, and when the browser never asks', async () => {
  const refused = world(() => Promise.reject(new Error('there is no such file')))
  await refused.start()
  expect(said()).toBe('docs did not download: there is no such file')
  await wait(10_000)
  cleanup()

  const w = world()
  await w.start()
  await w.say({ state: 'failed', error: 'the file changed' })
  expect(said()).toBe('docs.zip did not download: the file changed')
  await wait(10_000)
  await w.start()
  await w.lose()
  expect(said()).toBe('docs.zip did not download: the connection to agentloft ended')
  await wait(10_000)
  cleanup()

  const never = world()
  await never.start()
  await wait(60_000)
  expect(said()).toContain('docs.zip did not download: the browser did not ask for it')
  expect(never.heard.size).toBe(0)
})

it('in the app’s window elsewhere, one that took long to get ready waits for a press, which the app wants to see', async () => {
  const ready: ((got: unknown) => void)[] = []
  const w = world(() => new Promise((resolve) => void ready.push(resolve)))
  const slow = async (i: number) => {
    await w.start()
    await wait(4000)
    await act(async () => ready[i]!({ download: 7, token: 'T', name: 'docs.zip', path: 'a/docs' }))
  }
  await slow(0)
  expect(clicked, 'a browser takes it as it is').toEqual(['/d/T true'])
  await w.say({ state: 'done' })
  await wait(10_000)

  app.remote = {}
  await slow(1)
  expect(clicked).toHaveLength(1)
  expect(screen.getByText('docs.zip is ready')).toBeTruthy()
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Save…' })))
  expect(clicked).toHaveLength(2)
  await w.say({})
  await wait(58_000)
  expect(w.calls.filter((c) => (c as string[])[0] === 'files.cancelDownload'), 'the wait for the press is over').toEqual([])
  await w.say({ state: 'cancelled' })
  await wait(1000)
  expect(said(), 'not saved after all: the person knows').toBe('')

  await slow(2)
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Cancel: docs.zip is ready' })))
  expect(w.calls.at(-1)).toEqual(['files.cancelDownload', { download: 7 }])
  expect([clicked.length, said()]).toEqual([2, ''])

  await slow(3)
  await wait(55_000)
  expect(said()).toContain('docs.zip did not download: it waited a minute for Save')
})

/** One in the app's window elsewhere that is ready, and waits for Save…. */
async function waiting(w: ReturnType<typeof world>) {
  app.remote = {}
  await w.start(performance.now() - 4000)
  expect(screen.getByText('docs.zip is ready')).toBeTruthy()
}

it('in the app’s window elsewhere the time runs from the press, not from when this part was loaded', async () => {
  const w = world()
  await waiting(w)
  expect(clicked).toEqual([])
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Save…' })))
  expect(clicked).toEqual(['/d/T true'])
  await w.say({ state: 'done' })
  await wait(10_000)
})

it('one that ends while it waits for Save… says so at once, with the reason', async () => {
  const w = world()
  await waiting(w)
  await w.say({ state: 'failed', error: 'its folder may not be read any more' })
  expect(said()).toBe('docs.zip did not download: its folder may not be read any more')
  await wait(10_000)

  await waiting(w)
  await w.lose()
  await w.back()
  expect(said()).toBe('docs.zip did not download: the connection to agentloft ended')
  expect([clicked, w.heard.size]).toEqual([[], 0])
})

it('what the daemon said before it answered counts, and so does a connection that is another by then', async () => {
  const ready: ((got: unknown) => void)[] = []
  const w = world(() => new Promise((resolve) => void ready.push(resolve)))
  await w.start()
  await w.say({ state: 'failed', error: 'its folder may not be read any more' })
  await act(async () => ready[0]!({ download: 7, token: 'T', name: 'docs.zip', path: 'a/docs' }))
  expect(said()).toBe('docs.zip did not download: its folder may not be read any more')
  await wait(10_000)
  await w.start()
  await w.lose()
  await act(async () => ready[1]!({ download: 7, token: 'T', name: 'docs.zip', path: 'a/docs' }))
  expect(said()).toBe('docs.zip did not download: the connection to agentloft ended')
  expect(clicked).toEqual([])
})

it('says so when the app did not take it, before or after the daemon is done with it', async () => {
  const no = new Set<(token: string) => void>()
  const refuse = (token: string) => act(async () => no.forEach((l) => l(token)))
  const words = 'docs.zip did not download: the app saves a file only right after a click, or after Enter or Space. Try again that way.'
  for (const before of [[], [{}, { state: 'cancelled' }], [{ state: 'done' }]] as const) {
    app.remote = { onDownloadRefused: (l: (token: string) => void) => (no.add(l), () => void no.delete(l)) }
    const w = world()
    await w.start()
    expect(clicked.splice(0)).toHaveLength(1)
    await refuse('another')
    for (const d of before) await w.say(d)
    expect(said()).toBe('')
    await refuse('T')
    expect(said()).toBe(words)
    await wait(10_000)
    expect(no.size + w.heard.size).toBe(0)
    cleanup()
  }
})
