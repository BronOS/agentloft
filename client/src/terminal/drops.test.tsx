// Files dropped on a terminal: here their own paths are pasted at once; elsewhere they go up, and the daemon types where
// they are, or the person presses the button for it.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Session } from '../session/session.ts'
import { Toasts } from '../ui/toast.tsx'
import { dropOn, type On } from './drops.tsx'

const app = vi.hoisted(() => ({ bridge: null as { pathOf?: (f: File) => string } | null, why: null as string | null }))
vi.mock('@agentloft/sdk/bridge.ts', () => ({
  get bridge() {
    return app.bridge
  },
  remoteWindow: null,
}))
vi.mock('../files/send.ts', () => ({
  sendAll: async (_c: unknown, _u: number, jobs: { index: number; file: File }[]) =>
    new Map(jobs.map((j) => [j.index, app.why === null ? { path: `/tmp/drops/1/${j.file.name}` } : { why: app.why }])),
}))
beforeEach(() => {
  app.bridge = null
  app.why = null
})
afterEach(cleanup)

const file = (name: string) => new File(['x'], name)
const dropped = (...names: string[]) => ({ files: names.map(file), folders: new Set<File>() })

function world(answers: { typed?: boolean | Error; here?: boolean; refused?: { file: number; why: string }[] } = {}) {
  const calls: [string, unknown][] = []
  const clients = new Set<() => void>()
  const client = {
    call: async (method: string, params: unknown) => {
      calls.push([method, params])
      if (method === 'terminal.drop') return { upload: 4, taken: [], refused: answers.refused ?? [] }
      if (method !== 'terminal.typeDrop') return {}
      if (answers.typed instanceof Error) throw answers.typed
      return { typed: (params as { clicked: boolean }).clicked || (answers.typed ?? true) }
    },
  }
  const session = { client: client as unknown, onClient: (l: () => void) => (clients.add(l), () => void clients.delete(l)) }
  const pasted: string[] = []
  const on: On = { terminal: 9, title: 'Claude Code', here: () => answers.here ?? true, paste: (t) => pasted.push(t), focus: () => void pasted.push('focus') }
  render(<Toasts />)
  const at = document.querySelectorAll('.al-toast').length
  const said = () => [...document.querySelectorAll('.al-toast')].slice(at).map((t) => t.querySelector('span')!.textContent)
  const drop = (d: ReturnType<typeof dropped>) => act(async () => void (await dropOn(session as unknown as Session, on, d)))
  const lose = () =>
    act(async () => {
      session.client = null
      for (const l of clients) l()
    })
  return { calls, pasted, said, drop, lose, methods: () => calls.map(([m]) => m) }
}

it('here the paths are pasted at once, folders too, and nothing goes up', async () => {
  app.bridge = { pathOf: (f) => `/Users/dana/Desktop/${f.name}` }
  const w = world()
  const d = dropped('a.png', "it's.md", 'folder')
  d.folders.add(d.files[2]!)
  await w.drop(d)
  expect(w.pasted).toEqual([String.raw`/Users/dana/Desktop/a.png '/Users/dana/Desktop/it'\''s.md' /Users/dana/Desktop/folder `])
  expect(w.calls).toEqual([])
})

it.each([['an older app', {}], ['a picture dragged out of a page, which is on no disk', { pathOf: () => '' }]])('%s: the file goes up as from anywhere', async (_, bridge) => {
  app.bridge = bridge
  const w = world()
  await w.drop(dropped('a.png'))
  expect(w.pasted).toEqual([])
  expect(w.methods()).toEqual(['terminal.drop', 'terminal.typeDrop', 'files.endUpload'])
})

it('elsewhere the daemon types the paths while the person is still there', async () => {
  const w = world()
  await w.drop(dropped('a.png', 'b.md'))
  expect(w.calls).toEqual([
    ['terminal.drop', { terminal: 9, files: [{ path: 'a.png', size: 1 }, { path: 'b.md', size: 1 }] }],
    ['terminal.typeDrop', { terminal: 9, upload: 4, clicked: false }],
    ['files.endUpload', { upload: 4 }],
  ])
  expect(w.said()).toEqual([])
})

it.each([
  ['who went on to something else', { here: false }, ['terminal.drop']],
  ['whom the daemon found typing, or whose agent is busy', { typed: false }, ['terminal.drop', 'terminal.typeDrop']],
])('a person %s presses the button', async (_, answers, before) => {
  const w = world(answers)
  await w.drop(dropped('a.png'))
  expect(w.methods()).toEqual(before)
  expect(w.said()).toEqual(['a.png is uploaded for Claude Code'])
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Paste the path' })))
  expect(w.calls.slice(before.length)).toEqual([
    ['terminal.typeDrop', { terminal: 9, upload: 4, clicked: true }],
    ['files.endUpload', { upload: 4 }],
  ])
  expect(w.pasted).toEqual(['focus'])
  expect(w.said()).toEqual([])
})

it('the button goes when it is not wanted, and with the connection', async () => {
  const w = world({ here: false })
  await w.drop(dropped('a.png', 'b.png'))
  expect(w.said()).toEqual(['2 files are uploaded for Claude Code'])
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Do not paste: 2 files' })))
  expect(w.methods()).toEqual(['terminal.drop', 'files.endUpload'])
  await w.drop(dropped('a.png'))
  await w.lose()
  expect(w.said()).toEqual([])
})

it('a terminal that is gone says where the file is', async () => {
  const w = world({ typed: new Error('failed: terminal closed') })
  await w.drop(dropped('my a.png'))
  expect(w.said()).toEqual(["Its path was not typed: terminal closed. The file is at '/tmp/drops/1/my a.png'"])
})

it('a folder, a refused file and one that fails go nowhere, and nothing is typed', async () => {
  const w = world()
  const d = dropped('folder')
  d.folders.add(d.files[0]!)
  await w.drop(d)
  expect(w.calls).toEqual([])
  expect(w.said().at(-1)).toMatch(/^A folder cannot be dropped on a terminal here/)
  const r = world({ refused: [{ file: 1, why: 'a file uploads up to 2 GB' }] })
  await r.drop(dropped('a', 'big'))
  expect(r.methods()).toEqual(['terminal.drop', 'files.endUpload'])
  expect(r.said().at(-1)).toBe('2 files did not go up, because of big: a file uploads up to 2 GB')
  app.why = 'it cannot be read any more'
  const f = world()
  await f.drop(dropped('a'))
  expect(f.methods()).toEqual(['terminal.drop', 'files.endUpload'])
})
