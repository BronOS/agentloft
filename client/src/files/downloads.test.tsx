// How a download goes, as the window tells it: nothing for one that is over at once, a line with Cancel for one that takes
// a moment, and why when it fails. The browser's part is a click on a link; e2e has the real one.

import type { DownloadData } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Session } from '../session/session.ts'
import { Toasts } from '../ui/toast.tsx'
import { download } from './downloads.tsx'

const app = vi.hoisted(() => ({ remote: null as object | null }))
vi.mock('@agentloft/sdk/bridge.ts', () => ({
  bridge: null,
  get remoteWindow() {
    return app.remote
  },
}))

const clicked: string[] = []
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
  vi.restoreAllMocks()
})

function world(answer: () => Promise<unknown> = async () => ({ download: 7, token: 'T', name: 'docs.zip' })) {
  const calls: unknown[] = []
  const heard = new Set<(d: DownloadData) => void>()
  const clients = new Set<() => void>()
  const client = {
    call: (method: string, params: unknown) => {
      calls.push([method, params])
      return method === 'files.download' ? answer() : Promise.resolve({})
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
  const start = () => act(async () => void download(session as unknown as Session, 'p1', 'a/docs'))
  return { calls, heard, say, lose, start }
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
  await act(async () => ready[0]!({ download: 7, token: 'T', name: 'docs.zip' }))
  expect(w.calls.at(-1)).toEqual(['files.cancelDownload', { download: 7 }])
  expect([clicked, said()]).toEqual([[], ''])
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
    await act(async () => ready[i]!({ download: 7, token: 'T', name: 'docs.zip' }))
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
  expect(said(), 'not saved after all: the person knows').toBe('')

  await slow(2)
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Cancel: docs.zip is ready' })))
  expect(w.calls.at(-1)).toEqual(['files.cancelDownload', { download: 7 }])
  expect([clicked.length, said()]).toEqual([2, ''])

  await slow(3)
  await wait(55_000)
  expect(said()).toContain('docs.zip did not download: it waited a minute for Save')
})
