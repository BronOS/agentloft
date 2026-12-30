// A file shown by its opener's page: the pane asks for the view, gives the page its one file, and shows the file itself
// when the plugin cannot.

import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo, FilesReadResult, PluginInfo, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { WinContext, type Win } from '../context.ts'
import { Hosts } from '../plugins/frames.ts'
import { HostsContext } from '../plugins/ViewHost.tsx'
import { Compare } from './Compare.tsx'
import { FilePane, loadOwners } from './FilePane.tsx'
import { viewsOfFiles } from './views.ts'

beforeAll(() => loadOwners())
beforeEach(() => vi.stubGlobal('fetch', async () => new Response('hello')))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const FILE: FileInfo = { id: 3, project: 'p1', path: 'docs/plan.probe', opener: { kind: 'plugin', plugin: 'dev.x', opener: 'probe' }, preview: false, generation: 1, line: 4 }
const PLUGIN = { id: 'dev.x', name: 'Probe', version: '1.0.0', state: 'ok', on: ['p1'] } as unknown as PluginInfo
const view = (placement: number, generation: number, over: Partial<ViewInfo> = {}): ViewInfo => ({ placement, project: 'p1', plugin: 'dev.x', pluginName: 'Probe', view: 'file', place: 'file', title: 'Probe', backend: 'up', dirty: false, hosts: ['file'], file: { file: 3, generation, write: false }, ...over })
const refused = (reason?: string) => new ProtocolError('refused', 'no', undefined, undefined, reason)
const FACTS = { size: 5, revision: 'r', text: { utf8: true, lineEnds: 'lf', bom: false } }
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 5))))

const nothing = () => {}
const byId = (v: ViewInfo) => new Map([[v.placement, v]])

/** A pane; `views` answers each ask for a view with the one the daemon then sends, or refuses. */
async function pane(o: { views: (generation: number) => ViewInfo | Error; read?: (form?: string) => unknown; plugins?: PluginInfo[] }) {
  const hosts = new Hosts()
  let set: (f: (s: { f: FileInfo; views: ViewInfo[] }) => { f: FileInfo; views: ViewInfo[] }) => void = nothing
  function Host() {
    const [s, change] = useState({ f: FILE, views: [] as ViewInfo[] })
    set = change
    const win = { files: new Map([[s.f.id, s.f]]), views: new Map(s.views.map((v) => [v.placement, v])), guest: false, actions: {} } as unknown as Win
    return (
      <WinContext.Provider value={win}>
        <HostsContext.Provider value={hosts}>
          <FilePane file={3} />
        </HostsContext.Provider>
      </WinContext.Provider>
    )
  }
  const r = renderInApp(<Host />, {
    live: true,
    files: [FILE],
    plugins: o.plugins ?? [PLUGIN],
    answer: (m, p) => {
      if (m === 'files.view') {
        const v = o.views((p as { generation: number }).generation)
        if (v instanceof Error) throw v
        set((s) => ({ ...s, views: [...s.views.filter((x) => x.placement !== v.placement), v] }))
        return { placement: v.placement }
      }
      const form = (p as { form?: string }).form
      return o.read?.(form) ?? { ...FACTS, ...(form ? { bytes: { token: 't', length: 5, cut: false } } : {}) }
    },
  })
  await settle()
  return {
    ...r,
    hosts,
    asks: () => r.calls.filter((c) => c.method === 'files.view').map((c) => (c.params as { generation: number }).generation),
    show: async (f: Partial<FileInfo>) => {
      act(() => set((s) => ({ ...s, f: { ...s.f, ...f } })))
      await settle()
    },
    drop: async () => {
      act(() => set((s) => ({ ...s, views: [] })))
      await settle()
    },
  }
}

/** A pane whose page may write, with one text read and another on disk now. */
async function typedIn() {
  let on: { text: string; revision: string } | null = { text: 'theirs\nend', revision: 'r' }
  vi.stubGlobal('fetch', async () => new Response(on?.text))
  const r = await pane({
    views: (g) => view(9, g, { file: { file: 3, generation: g, write: true } }),
    read: (form) => (on === null ? Promise.reject(new ProtocolError('failed', 'no', undefined, undefined, 'notFound')) : { ...FACTS, size: on.text.length, revision: on.revision, ...(form ? { bytes: { token: 't', length: on.text.length, cut: false } } : {}) }),
  })
  const file = r.hosts.file(3)!
  const shown: string[] = []
  const page = file.open!({ change: (t) => void shown.push(t), flush: async () => {}, hold: () => {} })
  const { at } = (await file.read('text', new AbortController().signal)) as { at: number }
  return {
    ...r,
    shown,
    type: (text: string) => act(async () => page.edited(text, at)),
    reconnect: async (text: string | null) => {
      on = text === null ? null : { text, revision: 'r2' }
      act(() => r.setClient(null))
      act(() => r.setClient('new'))
      await settle()
    },
  }
}

describe('a file its opener’s page shows', () => {
  it('gets a place for the page, which is given the file alone', async () => {
    const r = await pane({ views: (g) => view(9, g) })
    expect(r.asks()).toEqual([1])
    expect(r.container.querySelector('.vplace')).toBe(r.hosts.get(9))
    expect(r.container.querySelector('pre')).toBeNull()
    expect(screen.getByText('Probe').className).toBe('by')
    const given = r.hosts.file(3)!
    expect({ ...given, near: null, read: null, open: null, drawn: null }).toEqual({ near: null, generation: 1, name: 'plan.probe', line: 4, readOnly: true, revision: 'r', read: null, open: null, drawn: null })
    const never = new AbortController().signal
    expect(await given.read('text', never)).toEqual({ text: 'hello', at: expect.any(Number) as number })
    expect(new Uint8Array(((await given.read('bytes', never)) as { bytes: ArrayBuffer }).bytes)).toHaveLength(5)
  })

  it('a page may only change a file its opener writes and that can be written', async () => {
    const r = await pane({ views: (g) => view(9, g, { file: { file: 3, generation: g, write: true } }) })
    expect(r.hosts.file(3)!.readOnly).toBe(false)
    cleanup()
    const held = await pane({ views: (g) => view(9, g, { file: { file: 3, generation: g, write: true } }), read: () => ({ ...FACTS, readOnly: 'hardLinks' }) })
    expect(held.hosts.file(3)!.readOnly).toBe(true)
  })

  it('a file that can be changed now, or no more, tells its page; not over text that is not saved', async () => {
    let is: Record<string, unknown> = { ...FACTS, readOnly: 'noWrite' }
    const r = await pane({ views: (g) => view(9, g, { file: { file: 3, generation: g, write: true } }), read: (form) => ({ ...is, ...(form ? { bytes: { token: 't', length: 5, cut: false } } : {}) }) })
    const now = async (next: Record<string, unknown>) => {
      is = { ...FACTS, ...next }
      act(() => r.setClient(null))
      act(() => r.setClient('new'))
      await settle()
      return r.hosts.file(3)!.readOnly
    }
    expect(r.hosts.file(3)!.readOnly).toBe(true)
    expect(await now({ revision: 'r2' })).toBe(false)
    expect(await now({ revision: 'r3', readOnly: 'noWrite' })).toBe(true)
    expect(await now({ revision: 'r4' })).toBe(false)
    const file = r.hosts.file(3)!
    const page = file.open!({ change: () => {}, flush: async () => {}, hold: () => {} })
    const { at } = (await file.read('text', new AbortController().signal)) as { at: number }
    act(() => r.setClient(null))
    act(() => page.edited('mine', at))
    expect(await now({ revision: 'r5', readOnly: 'noWrite' })).toBe(false)
  })

  it('says that a text is being typed, and offers the person the choice when the file changed meanwhile', async () => {
    const r = await typedIn()
    await r.type('mine\nend')
    expect(screen.getByText('Editing…')).toBeTruthy()
    await r.reconnect('others\nend')
    expect(screen.getByText('This file changed on disk while you were typing')).toBeTruthy()
    expect(screen.getByText('Not saved')).toBeTruthy()
    // The page stays under the notice.
    expect(r.hosts.get(9)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }))
    expect([...r.container.querySelectorAll('.compare mark')].map((m) => m.textContent)).toEqual(['mine', 'others'])
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(r.hosts.get(9)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Take the one on disk' }))
    await settle()
    expect(r.shown.at(-1)).toBe('others\nend')
    expect(screen.queryByText('Not saved')).toBeNull()
  })

  it('two texts are said to differ in line ends alone only when they do, however long they are', async () => {
    const lines = Array.from({ length: 2100 }, (_, n) => `line ${n}`)
    const compare = (disk: string) =>
      renderInApp(<Compare file={3} mine={lines.join('\n')} disk={{ revision: 'r2', text: disk, is: FACTS as FilesReadResult }} keep={nothing} take={null} close={nothing} />)
    compare(lines.join('\r\n'))
    expect(screen.getByText('Only the line ends differ.')).toBeTruthy()
    cleanup()
    compare(lines.toReversed().join('\n'))
    expect(screen.queryByText('Only the line ends differ.')).toBeNull()
  })

  it('the keys follow to the two texts, and stay with the file when the conflict ends by itself', async () => {
    const r = await typedIn()
    await r.type('mine')
    await r.reconnect('others')
    const compare = screen.getByRole('button', { name: 'Compare' })
    compare.focus()
    fireEvent.click(compare)
    await settle()
    expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Your text and the text on disk' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await settle()
    // It goes on by itself: the disk says what was typed.
    screen.getByRole('button', { name: 'Keep mine' }).focus()
    await r.reconnect('mine')
    await settle()
    expect(screen.queryByText('This file changed on disk while you were typing')).toBeNull()
    expect(document.activeElement).toBe(r.container.querySelector('.fbody'))
  })

  it('a screen reader hears what needs the person, and not each pause in their typing', async () => {
    const r = await typedIn()
    const live = () => r.container.querySelector('output.saved')!.getAttribute('aria-live')
    await r.type('mine')
    expect([screen.getByText('Editing…'), live()]).toEqual([expect.anything(), 'off'])
    await r.reconnect('others')
    expect([screen.getByText('Not saved'), live()]).toEqual([expect.anything(), 'polite'])
  })

  it('what is typed for a file that is gone stays on show, with the way to save it again', async () => {
    const r = await typedIn()
    await r.type('mine')
    act(() => r.setClient(null))
    expect(screen.getByText('Not saved yet')).toBeTruthy()
    await r.reconnect(null)
    expect(screen.getByText('This file is gone')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save it again' })).toBeTruthy()
    expect(r.hosts.get(9)).not.toBeNull()
  })

  it('the next file in the pane gets a view of its own, and never the one before', async () => {
    const r = await pane({ views: (g) => (g === 2 ? new ProtocolError('refused', 'later') : view(8 + g, g)) })
    const first = r.hosts.file(3)!
    // The daemon's word that the first view is gone comes a moment later: it is out of its place already.
    await r.show({ path: 'docs/next.probe', generation: 2 })
    expect(r.hosts.get(9)).toBeNull()
    expect(r.container.querySelector('pre')!.textContent).toBe('hello')
    await r.show({ path: 'docs/third.probe', generation: 3 })
    expect(r.hosts.get(11)).not.toBeNull()
    expect(r.hosts.file(3)).toMatchObject({ generation: 3, name: 'third.probe' })
    expect(first.generation).toBe(1)
    expect(r.asks()).toEqual([1, 2, 3])
  })

  it('what a page reads after the pane moved on is refused, in words that name no file', async () => {
    const r = await pane({ views: (g) => view(9, g), read: (form) => (form ? Promise.reject(refused('changed')) : FACTS) })
    const answer = await r.hosts.file(3)!.read('text', new AbortController().signal)
    expect(answer).toMatchObject({ error: { code: 'unavailable' } })
    expect(JSON.stringify(answer)).not.toMatch(/plan|docs/)
  })

  it('core shows the text when the plugin cannot, says so, and asks again once the plugin changed', async () => {
    let off = true
    const r = await pane({ views: (g) => (off ? refused() : view(9, g)), plugins: [{ ...PLUGIN, on: [] }] })
    expect(r.container.querySelector('pre')!.textContent).toBe('hello')
    expect(screen.getByText('Probe can’t show it now')).toBeTruthy()
    expect(r.asks()).toEqual([1])
    off = false
    r.update((m) => ({ ...m, plugins: [PLUGIN] }))
    await settle()
    expect(r.hosts.get(9)).not.toBeNull()
    expect(screen.queryByText('Probe can’t show it now')).toBeNull()
  })

  it('and its card when it is not text', async () => {
    const r = await pane({
      views: () => refused(),
      read: (form) => {
        if (form) throw new ProtocolError('failed', 'no', undefined, undefined, 'notText')
        return { size: 2048, revision: 'r', readOnly: 'notText' }
      },
    })
    expect(screen.getByText('2 KB. This is not text, and Probe can’t show it now.')).toBeTruthy()
    expect(r.hosts.get(9)).toBeNull()
  })

  it('a view that went away is asked for again, but not for ever', async () => {
    const r = await pane({ views: (g) => view(9, g) })
    for (let i = 0; i < 4; i++) await r.drop()
    expect(r.asks()).toEqual([1, 1, 1])
    expect(r.container.querySelector('pre')!.textContent).toBe('hello')
  })

  it('a file that is gone says so, page or not', async () => {
    const r = await pane({ views: (g) => view(9, g), read: () => Promise.reject(new ProtocolError('failed', 'no', undefined, undefined, 'notFound')) })
    expect(screen.getByText('This file is gone')).toBeTruthy()
    expect(r.hosts.get(9)).toBeNull()
  })

  it('only the view of the pane’s own generation and plugin counts', () => {
    const files = new Map([[3, { ...FILE, generation: 2 }]])
    expect(viewsOfFiles([3], files, byId(view(9, 2)))).toEqual([9])
    expect(viewsOfFiles([3], files, byId(view(9, 1)))).toEqual([])
    expect(viewsOfFiles([3], files, byId(view(9, 2, { plugin: 'dev.other' })))).toEqual([])
    expect(viewsOfFiles([4], files, byId(view(9, 2)))).toEqual([])
  })
})
