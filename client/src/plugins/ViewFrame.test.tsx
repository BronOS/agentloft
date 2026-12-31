import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_FILES, type Act } from './channel.ts'
import { runAct, type EffectDeps } from './effects.ts'
import { LOAD_MS, MAX_NEAR, MAX_READS, MAX_SAVES, MAX_UPLOADS, ViewFrame, type Attached, type FrameHandle, type ViewFrameProps } from './ViewFrame.tsx'
import { guardFrameFocus } from './frameFocus.ts'
import { ACTIVE_MS } from './gesture.ts'
import type { FileAnswer, NotesPage, PageFile, PageNear, PageSide, TextPassage } from './pageFile.ts'

afterEach(cleanup)

const THEME = { name: 'hearth', scheme: 'dark' as const, colors: {}, mono: { family: 'Mono', size: 13 } }

function attached(over: Partial<Attached> = {}) {
  const calls: string[] = []
  const a: Attached = {
    url: 'http://localhost:7433/v/tK/reviewer@0.8.0/index.html',
    nonce: 'n0',
    from: {},
    post: () => void calls.push('post'),
    dirty: () => void calls.push('dirty'),
    act: async () => void calls.push('act'),
    shown: () => void calls.push('shown'),
    left: () => void calls.push('left'),
    detach: () => void calls.push('detach'),
    ...over,
  }
  return { a, calls }
}

/** Gives the frame a page window and says ready from it: the port the page gets. */
async function handshake(f: HTMLIFrameElement, nonce = 'n0'): Promise<MessagePort> {
  const ports: MessagePort[] = []
  const win = { postMessage: (_m: unknown, _o: string, t?: Transferable[]) => void ports.push(t![0] as MessagePort) }
  Object.defineProperty(f, 'contentWindow', { value: win })
  await act(async () => void dispatchEvent(new MessageEvent('message', { data: { type: 'al-ready', nonce }, source: win as never })))
  expect(ports).toHaveLength(1)
  return ports[0]!
}

/** The next message the page gets, past the ones it was sent before. */
function nextOn(port: MessagePort, t: string): Promise<Record<string, unknown>> {
  return new Promise((res) => {
    const on = (e: MessageEvent) => {
      if ((e.data as { t?: string }).t !== t) return
      port.removeEventListener('message', on)
      res(e.data as Record<string, unknown>)
    }
    port.addEventListener('message', on)
    port.start()
  })
}

async function mount(over: Partial<ViewFrameProps> = {}, a = attached()) {
  let handle: FrameHandle | null = null
  const props: ViewFrameProps = {
    pluginName: 'Reviewer',
    title: 'Diff',
    backend: 'up',
    host: { kind: 'tab', width: 800, height: 600 },
    theme: THEME,
    keys: { app: [], declared: [] },
    blob: '/v/tK/blob',
    attach: async () => a.a,
    handle: (h) => void (handle = h),
    ...over,
  }
  const r = render(<ViewFrame {...props} />)
  await act(async () => {})
  return { ...r, ...a, props, handle: () => handle, iframe: () => document.querySelector('iframe') }
}

// happy-dom loads no frame pages and prints a DOMException for each; nothing here needs a page.

const cover = () => document.querySelector('.dropcover.on')
const settled = () => act(() => new Promise((r) => setTimeout(r, 50)))

const tooMany = (id: number) => ({ t: 'read', id, error: { code: 'limited', reason: 'busy', message: expect.any(String) } })

/** What lies near a file, as the page's asks came to it. */
function nearby() {
  const asked: { what: string; with: unknown[]; signal: AbortSignal; answer: (how: never) => void }[] = []
  const later = (what: string) => (...all: unknown[]) => new Promise<never>((answer) => void asked.push({ what, with: all.slice(0, -1), signal: all.at(-1) as AbortSignal, answer }))
  const kept: unknown[] = []
  const near: PageNear = {
    picture: later('picture'),
    hasFiles: later('hasFiles'),
    follow: later('follow'),
    addPicture: later('addPicture'),
    kept: () => kept.at(-1) as never,
    keep: (value) => void kept.push(value),
  }
  const file: PageFile = { generation: 1, name: 'a.md', readOnly: false, read: async () => ({ text: 'hi' }), near, drawn: () => {} }
  return { asked, kept, file }
}

describe('a view frame', () => {
  it('a_view_frame_has_exactly_allow_scripts', async () => {
    const v = await mount()
    const f = v.iframe()!
    expect(f.getAttribute('sandbox')).toBe('allow-scripts')
    expect(f.getAttribute('allow')).toBeNull()
    // The theme comes in the address, so the page draws its first frame in it.
    expect(f.getAttribute('src')).toBe('http://localhost:7433/v/tK/reviewer@0.8.0/index.html#al=n0.hearth.dark')
    expect(v.container.querySelector('[data-view-state]')!.getAttribute('data-view-state')).toBe('loading')
  })

  it('a page that never says it is ready is said to have not loaded, until it does', async () => {
    vi.useFakeTimers()
    try {
      const v = await mount()
      expect(screen.getByText('Starting Reviewer…')).toBeTruthy()
      await act(async () => void vi.advanceTimersByTime(LOAD_MS))
      expect(screen.getByText('Reviewer’s page did not load')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
      // A slow page still comes up.
      const port = await handshake(v.iframe()!)
      expect(screen.queryByText('Reviewer’s page did not load')).toBeNull()
      port.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a backend that restarts is down, then up, for the page: what view.js turns into onReconnect', async () => {
    const v = await mount({ backend: 'up' })
    const port = await handshake(v.iframe()!)
    // Once ready, the page is told the backend's state as it is (up); then each change.
    expect(await nextOn(port, 'state')).toEqual({ t: 'state', backend: 'up' })
    const down = nextOn(port, 'state')
    v.rerender(<ViewFrame {...v.props} backend="restarting" />)
    expect(await down).toEqual({ t: 'state', backend: 'down' })
    const up = nextOn(port, 'state')
    v.rerender(<ViewFrame {...v.props} backend="up" />)
    expect(await up).toEqual({ t: 'state', backend: 'up' })
    port.close()
  })

  it('a new look does not change the page’s address: it goes over the channel, and the page stays', async () => {
    const v = await mount()
    const port = await handshake(v.iframe()!)
    // The look it was opened in comes first, when it says ready; then the new one.
    await nextOn(port, 'theme')
    const theme = nextOn(port, 'theme')
    v.rerender(<ViewFrame {...v.props} theme={{ ...THEME, scheme: 'light' }} />)
    await act(async () => {})
    expect(v.iframe()!.getAttribute('src')).toBe('http://localhost:7433/v/tK/reviewer@0.8.0/index.html#al=n0.hearth.dark')
    expect(await theme).toMatchObject({ t: 'theme', scheme: 'light' })
  })

  it('a_second_load_ends_the_instance', async () => {
    const v = await mount()
    const f = v.iframe()!
    fireEvent.load(f)
    expect(v.calls).not.toContain('left')
    fireEvent.load(f)
    expect(v.calls).toContain('left')
    expect(screen.getByText('This view left its page')).toBeTruthy()
    expect(v.container.querySelector('[data-view-state]')!.getAttribute('data-view-state')).toBe('left')
    // Reload attaches a new instance.
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    await act(async () => {})
    expect(v.iframe()).not.toBeNull()
  })

  it('a page that takes the keyboard twice without the person’s click is paused, until Show it again', async () => {
    const off = guardFrameFocus()
    try {
      const v = await mount()
      // The frame layer's slot, which the guard watches.
      v.container.classList.add('vframe')
      const term = document.createElement('textarea')
      document.body.append(term)
      term.focus()
      // The page focuses itself from its own script, the pointer nowhere near it.
      const grab = async () => {
        v.iframe()!.focus()
        await act(async () => {
          dispatchEvent(new FocusEvent('blur'))
          await new Promise((r) => setTimeout(r, 5))
        })
        expect(document.activeElement).toBe(term)
      }
      // Once: a page focusing its own field as it loads. The keys go back; the page stays.
      await grab()
      expect(v.iframe()).not.toBeNull()
      await grab()
      expect(v.iframe()).toBeNull()
      expect(v.container.querySelector('[data-view-state]')!.getAttribute('data-view-state')).toBe('paused')
      expect(screen.getByText('Reviewer’s page was paused')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Show it again' }))
      await act(async () => {})
      expect(v.iframe()).not.toBeNull()
      term.remove()
    } finally {
      off()
    }
  })

  it('a title with markup is text', async () => {
    const v = await mount({ title: '<img src=x onerror=alert(1)>', pluginName: '<b>R</b>' })
    expect(v.iframe()!.title).toBe('<img src=x onerror=alert(1)>, a view from <b>R</b>')
    expect(document.querySelector('img, b')).toBeNull()
  })

  it('a_chord_from_an_unfocused_frame_is_ignored, and so is one the person did not just press', async () => {
    const chords: unknown[] = []
    // Messages on a port arrive in order: a `dirty` after the key says the key was handled.
    let handled: (() => void) | null = null
    // The window's activation: a key press in the frame activates it; a page's timer does not.
    const nav = { userActivation: { isActive: true, hasBeenActive: true } } as unknown as Pick<Navigator, 'userActivation'>
    const v = await mount({ onChord: (c) => void chords.push(c), onDirty: () => handled?.(), activation: nav })
    const f = v.iframe()!
    const ports = [await handshake(f)]
    expect(v.container.querySelector('[data-view-state]')!.getAttribute('data-view-state')).toBe('ready')
    const chord = { code: 'KeyP', ctrl: false, alt: false, shift: true, meta: true }
    const send = async () => {
      const got = new Promise<void>((res) => (handled = res))
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
      ports[0]!.postMessage({ t: 'key', chord })
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
      ports[0]!.postMessage({ t: 'dirty', dirty: false })
      await act(async () => got)
    }
    await send()
    expect(chords).toEqual([])
    f.focus()
    expect(document.activeElement).toBe(f)
    await send()
    expect(chords).toEqual([chord])
    // One chord each time the focus enters the frame: a second, with the window still active, is the page's own.
    await send()
    expect(chords).toEqual([chord])
    const elsewhere = document.createElement('button')
    document.body.append(elsewhere)
    elsewhere.focus()
    f.focus()
    await send()
    expect(chords).toEqual([chord, chord])
    elsewhere.focus()
    f.focus()
    elsewhere.remove()
    // Focused, but no key press of the person's: a page sending on its own.
    ;(nav.userActivation as { isActive: boolean }).isActive = false
    await send()
    expect(chords).toEqual([chord, chord])
    ports[0]!.close()
  })

  it('a page’s effect goes to the daemon alone, which sends it back as client.effect: the frame runs none itself', async () => {
    const opened = vi.spyOn(window, 'open').mockImplementation(() => null)
    const acted: unknown[] = []
    const a = attached({ act: async (x, gesture, press) => void acted.push([x, gesture, press]) })
    const v = await mount({}, a)
    const port = await handshake(v.iframe()!)
    const done = nextOn(port, 'done')
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'act', id: 4, act: { kind: 'open', url: 'https://example.com/' } })
    expect(await act(async () => done)).toEqual({ t: 'done', id: 4 })
    expect(acted).toEqual([[{ kind: 'open', url: 'https://example.com/' }, false, undefined]])
    expect(opened).not.toHaveBeenCalled()
    expect(screen.queryByText(/wants to open/)).toBeNull()
    // The daemon's refusal is the page's answer.
    v.unmount()
    const r = attached({ act: async () => Promise.reject({ code: 'limited' }) })
    const w = await mount({}, r)
    const port2 = await handshake(w.iframe()!)
    const refused = nextOn(port2, 'done')
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port2.postMessage({ t: 'act', id: 5, act: { kind: 'copy', text: 'x' } })
    expect(await act(async () => refused)).toEqual({ t: 'done', id: 5, error: { code: 'limited' } })
    expect(opened).not.toHaveBeenCalled()
    opened.mockRestore()
    port.close()
    port2.close()
  })

  it('a page’s ask to send to an agent goes to the window’s popover, never to the daemon as an effect', async () => {
    const acted: unknown[] = []
    const asked: unknown[] = []
    const a = attached({ act: async (x) => void acted.push(x) })
    const v = await mount({ onSendToAgent: async (ask) => (asked.push(ask), { code: 'cancelled' }) }, a)
    const port = await handshake(v.iframe()!)
    const done = nextOn(port, 'done')
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'act', id: 6, act: { kind: 'sendToAgent', text: 'hi', to: 3 } })
    expect(await act(async () => done)).toEqual({ t: 'done', id: 6, error: { code: 'cancelled' } })
    expect(asked).toEqual([{ text: 'hi', to: 3 }])
    expect(acted).toEqual([])
    port.close()
    v.unmount()
    // Where the window has no popover to show, the page hears that it is not built.
    const w = await mount({}, attached({ act: async (x) => void acted.push(x) }))
    const port2 = await handshake(w.iframe()!)
    const none = nextOn(port2, 'done')
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port2.postMessage({ t: 'act', id: 7, act: { kind: 'sendToAgent' } })
    expect(await act(async () => none)).toEqual({ t: 'done', id: 7, error: { code: 'unavailable', reason: 'notBuilt' } })
    expect(acted).toEqual([])
    port2.close()
  })

  it('a page that gave up on its ask to send to an agent (its deadline passed) takes the ask back from the window', async () => {
    const signals: (AbortSignal | undefined)[] = []
    const v = await mount({ onSendToAgent: (_, signal) => (signals.push(signal), new Promise(() => {})) }, attached())
    const port = await handshake(v.iframe()!)
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'act', id: 9, act: { kind: 'sendToAgent', text: 'hi' } })
    await act(async () => void (await vi.waitFor(() => expect(signals).toHaveLength(1))))
    expect(signals[0]!.aborted).toBe(false)
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'cancel', id: 9 })
    await act(async () => void (await vi.waitFor(() => expect(signals[0]!.aborted).toBe(true))))
    port.close()
    v.unmount()
  })

  it('a page with notes speaks of its own text alone; a file’s lines are nothing to it, and it hears where the notes are', async () => {
    const heard: unknown[] = []
    let page: NotesPage<TextPassage> | null = null
    const v = await mount({
      notes: (p) => {
        page = p
        return { takes: (on) => heard.push(on), selected: (on) => heard.push(on), moved: (n) => heard.push(n), pressed: (id) => heard.push(id), end: () => heard.push('end') }
      },
    })
    const port = await handshake(v.iframe()!)
    const own = { start: 4, end: 9, quote: 'hello' }
    const line = { line: 1, column: 0, endLine: 1, endColumn: 5, quote: 'hello' }
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    for (const m of [{ t: 'takesNotes', on: true }, { t: 'selected', passage: line }, { t: 'selected', passage: own }, { t: 'moved', notes: [{ id: 1, ...own }, { id: 2, ...line }] }, { t: 'moved', notes: [{ id: 1, ...own }] }, { t: 'pressed', id: 1 }]) port.postMessage(m)
    await act(async () => void (await vi.waitFor(() => expect(heard).toHaveLength(4))))
    expect(heard).toEqual([true, own, [{ id: 1, ...own }], 1])
    const told = nextOn(port, 'notes')
    page!.show([{ id: 1, number: 1, ...own }])
    expect(await told).toEqual({ t: 'notes', notes: [{ id: 1, number: 1, ...own }] })
    port.close()
    v.unmount()
    expect(heard.at(-1)).toBe('end')
  })

  it('a file’s page hears that notes became possible, and that they stopped, while it is there', async () => {
    const heard: unknown[] = []
    const takes = (name: string): NonNullable<PageFile['notes']> => (page) => ({
      takes: (on) => (heard.push([name, on]), page.show([])),
      selected: (on) => heard.push([name, on]),
      moved: () => {},
      pressed: () => {},
      end: () => heard.push([name, 'end']),
    })
    const { file } = nearby()
    const v = await mount({ file })
    const port = await handshake(v.iframe()!)
    const passage = { line: 1, column: 0, endLine: 1, endColumn: 2, quote: 'hi' }
    const say = async (...all: object[]) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
      for (const m of all) port.postMessage(m)
      await settled()
    }
    await say({ t: 'takesNotes', on: true }, { t: 'selected', passage })
    expect(heard).toEqual([])
    const frame = v.iframe()
    const possible = nextOn(port, 'notes')
    const over = { ...file, notes: takes('over') }
    v.rerender(<ViewFrame {...v.props} file={over} />)
    expect(await act(async () => possible)).toEqual({ t: 'notes', notes: [] })
    await say({ t: 'selected', passage })
    // Another revision of the same file changes nothing for its notes.
    v.rerender(<ViewFrame {...v.props} file={{ ...over, revision: 'r2' }} />)
    await settled()
    expect(heard).toEqual([['over', true], ['over', passage]])
    const stopped = nextOn(port, 'notes')
    v.rerender(<ViewFrame {...v.props} file={file} />)
    expect(await act(async () => stopped)).toEqual({ t: 'notes', notes: null })
    await say({ t: 'selected', passage })
    expect(heard.slice(2)).toEqual([['over', 'end']])
    expect(v.iframe()).toBe(frame)
    port.close()
    v.unmount()
    expect(heard).toHaveLength(3)
  })

  it('an upload is the window’s to do: the page hears how far it is and where the files are, and can end its own', async () => {
    const asked: { folder: string; gesture: boolean; signal: AbortSignal }[] = []
    let finish: (how: { paths: (string | null)[] }) => void = vi.fn()
    const onUpload: ViewFrameProps['onUpload'] = (ask, gesture, signal, heard) => {
      asked.push({ folder: ask.folder, gesture, signal })
      heard(1, 2)
      return new Promise((r) => (finish = r))
    }
    const v = await mount({ onUpload }, attached())
    const port = await handshake(v.iframe()!)
    const say = (m: object) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
      port.postMessage(m)
    }
    // The test's port cannot carry a File; e2e has real ones.
    const files: never[] = []
    const way = nextOn(port, 'progress')
    say({ t: 'upload', id: 5, folder: 'docs', files })
    expect(await act(async () => way)).toEqual({ t: 'progress', id: 5, sent: 1, total: 2 })
    const done = nextOn(port, 'done')
    finish({ paths: ['docs/a.md'] })
    expect(await act(async () => done)).toEqual({ t: 'done', id: 5, paths: ['docs/a.md'] })
    say({ t: 'upload', id: 6, folder: '', files })
    await act(async () => void (await vi.waitFor(() => expect(asked).toHaveLength(2))))
    say({ t: 'cancel', id: 6 })
    await act(async () => void (await vi.waitFor(() => expect(asked[1]!.signal.aborted).toBe(true))))
    port.close()
    v.unmount()
    for (const [props, code] of [[{}, 'unavailable'], [{ guest: true, onUpload }, 'refused']] as const) {
      const w = await mount(props, attached())
      const p = await handshake(w.iframe()!)
      const no = nextOn(p, 'done')
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
      p.postMessage({ t: 'upload', id: 7, folder: '', files })
      expect(await act(async () => no)).toMatchObject({ t: 'done', id: 7, error: { code } })
      p.close()
      w.unmount()
    }
    expect(asked).toHaveLength(2)
  })

  it('files held over the page are the window’s: it asks the page only which folder, and takes the drop itself', { timeout: 10_000 }, async () => {
    const onDrop = vi.fn<NonNullable<ViewFrameProps['onDrop']>>(async () => ['docs/a.md', null])
    const said: string[] = []
    const v = await mount({ onDrop, onNoUpload: (why) => void said.push(why) }, attached())
    const port = await handshake(v.iframe()!)
    port.start()
    const heard: { t: string; n?: number }[] = []
    let folder: string | null = 'docs'
    let busy = false
    const say = (m: object) => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
      port.postMessage(m)
    }
    port.addEventListener('message', (e: MessageEvent) => {
      heard.push(e.data)
      if (e.data.t === 'drag' && e.data.n !== undefined && !busy) say({ t: 'place', n: e.data.n, folder })
    })
    const covered = async () => {
      say({ t: 'drag' })
      await settled()
      expect(cover()).not.toBeNull()
    }
    const file = new File(['x'], 'a.md')
    const dataTransfer = { types: ['Files'], dropEffect: '', items: [{ kind: 'string' }, { kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => null }] }
    const fire = async (type: 'dragOver' | 'drop' | 'dragLeave') => act(async () => void fireEvent[type](cover()!, { dataTransfer }))

    await covered()
    await fire('dragOver')
    await fire('drop')
    expect(cover(), 'the page is free again at once').toBeNull()
    await settled()
    expect(heard.at(-1)).toEqual({ t: 'dropped', paths: ['docs/a.md'], folder: 'docs' })
    expect(onDrop.mock.calls.map(([to, tops]) => [to, tops])).toEqual([['docs', [{ file, entry: null }]]])
    expect(heard.filter((m) => m.t === 'drag').at(-1), 'and hears that they are gone').toEqual({ t: 'drag' })

    // Where the page takes nothing, nothing goes anywhere.
    folder = null
    await covered()
    await fire('drop')
    await covered()
    await fire('dragLeave')
    expect(cover()).toBeNull()
    await covered()
    await act(async () => void fireEvent.keyDown(document.body, { key: 'Escape' }))
    expect(cover()).toBeNull()
    expect(onDrop).toHaveBeenCalledTimes(1)

    // A page that is busy at that moment has not said no: the person hears that nothing went.
    expect(said).toEqual([])
    busy = true
    await covered()
    await fire('drop')
    await act(() => vi.waitFor(() => expect(said).toHaveLength(1), { timeout: 5000 }))
    expect(said[0]).toMatch(/did not say in time where the files go, so nothing was taken\. Drop them again\.$/)
    expect(onDrop).toHaveBeenCalledTimes(1)
    port.close()
    v.unmount()

    // A guest's window, and one that says nothing of drops, has no cover.
    for (const props of [{ guest: true, onDrop }, {}]) {
      const w = await mount(props, attached())
      const p = await handshake(w.iframe()!)
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
      p.postMessage({ t: 'drag' })
      await act(() => new Promise((r) => setTimeout(r, 50)))
      expect(cover()).toBeNull()
      p.close()
      w.unmount()
    }
  })

  it('files the person chose that no upload takes are told to them, not only to the page', async () => {
    const said: string[] = []
    const person = { isActive: false, hasBeenActive: true }
    const nav = { userActivation: person } as unknown as Pick<Navigator, 'userActivation'>
    const onUpload = vi.fn(() => new Promise<never>(() => {}))
    const v = await mount({ onUpload, onNoUpload: (why) => void said.push(why), activation: nav }, attached())
    const port = await handshake(v.iframe()!)
    v.iframe()!.focus()
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    const post = (id: number, files: null[] = []) => port.postMessage({ t: 'upload', id, folder: '', files })
    const ask = async (id: number, files?: null[]) => {
      const done = nextOn(port, 'done')
      post(id, files)
      return act(async () => done)
    }
    const many = Array.from({ length: MAX_FILES + 1 }, () => null)
    expect(await ask(1, many)).toMatchObject({ id: 1, error: { code: 'limited', reason: 'tooBig' } })
    expect(said, 'a page by itself does not fill the window with words').toEqual([])
    person.isActive = true
    await ask(2, many)
    expect(said).toEqual(['Up to 2,000 files go up at once, and there are more than 20,000. Upload a smaller folder, or pack it into an archive first.'])
    person.isActive = false
    for (let id = 3; id < 3 + MAX_UPLOADS; id++) post(id)
    await act(async () => void (await vi.waitFor(() => expect(onUpload).toHaveBeenCalledTimes(MAX_UPLOADS))))
    person.isActive = true
    expect(await ask(20)).toMatchObject({ id: 20, error: { code: 'limited', reason: 'busy' } })
    expect(said.slice(1)).toEqual(['Nothing was uploaded: 4 uploads are under way already. Try again when one is done.'])
    port.close()
  })

  it('an ask to send a text past what the daemon takes is answered limited at once: no popover, no wait', async () => {
    const asked: unknown[] = []
    const v = await mount({ onSendToAgent: async (ask) => (asked.push(ask), null) }, attached())
    const port = await handshake(v.iframe()!)
    const done = nextOn(port, 'done')
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'act', id: 8, act: { kind: 'sendToAgent', text: 'x'.repeat(64 * 1024 + 1) } })
    expect(await act(async () => done)).toEqual({ t: 'done', id: 8, error: { code: 'limited', reason: 'tooBig' } })
    expect(asked).toEqual([])
    port.close()
    v.unmount()
  })

  it('a_page_message_presses_nothing: whatever a page sends, only its own instance hears it', async () => {
    let done: (() => void) | null = null
    const v = await mount({ onDirty: () => done?.() })
    const ports = [await handshake(v.iframe()!)]
    const got = new Promise<void>((res) => (done = res))
    // A page that tries every way to press a plugin's button, or core's.
    for (const m of [
      { t: 'press', plugin: 'dev.x.review', action: 'review', target: { terminal: 3 } },
      { t: 'action', plugin: 'dev.x.review', action: 'review' },
      { t: 'msg', data: { method: 'action.press', params: { plugin: 'dev.x.review', action: 'review' } } },
      { t: 'act', id: 1, act: { kind: 'press', action: 'review' } },
      { type: 'al-port', nonce: 'n0' },
      { t: 'dirty', dirty: true },
    ])
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
      ports[0]!.postMessage(m)
    await act(async () => got)
    // The frame has no way to press: its whole reach is the instance's post, dirty and act (here: one message post,
    // the dirty mark). An act it cannot read is dropped.
    expect(v.calls).toEqual(['post', 'dirty'])
    ports[0]!.close()
  })

  it('esc_goes_to_the_page_first', async () => {
    let closed = 0
    let closing: (() => void) | null = null
    const v = await mount({
      onEscape: () => {
        closed++
        closing?.()
      },
    })
    const port = await handshake(v.iframe()!)
    // Esc on core's chrome: the page is asked; it used it, so the overlay stays.
    const asked = nextOn(port, 'esc')
    const answer = v.handle()!.escape()
    await asked
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'esc', handled: true })
    expect(await act(async () => answer)).toBe(true)
    expect(closed).toBe(0)
    // Esc inside the page, which did not use it: the page says so unasked, and the overlay closes.
    const closed1 = new Promise<void>((res) => (closing = res))
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'esc', handled: false })
    await act(async () => closed1)
    expect(closed).toBe(1)
    port.close()
  })

  it('the_first_port_message_is_init, with the host, theme, keys and backend of that moment', async () => {
    const v = await mount({ backend: 'up', keys: { app: [], declared: [{ code: 'KeyK', ctrl: false, alt: false, shift: false, meta: true }] } })
    const port = await handshake(v.iframe()!)
    const first = await new Promise<Record<string, unknown>>((res) => {
      port.addEventListener('message', (e) => res(e.data as Record<string, unknown>), { once: true })
      port.start()
    })
    // The page reads where it is shown as `host` (view.host); `kind` is the name only in a later host message.
    expect(first).toMatchObject({ t: 'init', host: 'tab', width: 800, height: 600, backend: 'up', blob: '/v/tK/blob', theme: THEME })
    expect(first).not.toHaveProperty('kind')
    expect((first.keys as { declared: unknown[] }).declared).toHaveLength(1)
    port.close()
  })

  it('the keys go to the page again when they change: the person may give one away while it is open', async () => {
    const B = { code: 'KeyB', ctrl: false, alt: false, shift: false, meta: true }
    const v = await mount({ keys: { app: [B], declared: [], bold: B } })
    const port = await handshake(v.iframe()!)
    expect(await nextOn(port, 'keys')).toEqual({ t: 'keys', app: [B], declared: [], bold: B })
    const got: unknown[] = []
    port.addEventListener('message', (e) => (e.data as { t: string }).t === 'keys' && got.push(e.data))
    v.rerender(<ViewFrame {...v.props} keys={{ app: [B], declared: [], bold: B }} />)
    v.rerender(<ViewFrame {...v.props} keys={{ app: [B], declared: [] }} />)
    await vi.waitFor(() => expect(got).toEqual([{ t: 'keys', app: [B], declared: [] }]))
    port.close()
  })

  it('a_file_s_page_gets_its_name_line_and_bytes_and_never_where_it_is', async () => {
    const asked: string[] = []
    const drawn = vi.fn()
    const file: PageFile = {
      generation: 2,
      name: 'retry.ts',
      line: 12,
      readOnly: true,
      read: async (form) => (asked.push(form), form === 'text' ? { text: 'hi' } : { bytes: new Uint8Array([1, 255]).buffer, revision: 'r1' }),
      drawn,
    }
    const v = await mount({ file })
    expect(drawn).not.toHaveBeenCalled()
    const port = await handshake(v.iframe()!)
    expect((await nextOn(port, 'init')).file).toEqual({ name: 'retry.ts', line: 12, readOnly: true })
    expect(drawn).toHaveBeenCalledOnce()
    const text = nextOn(port, 'read')
    port.postMessage({ t: 'read', id: 1, form: 'text' })
    expect(await text).toEqual({ t: 'read', id: 1, text: 'hi' })
    const bytes = nextOn(port, 'read')
    port.postMessage({ t: 'read', id: 2, form: 'bytes' })
    expect(new Uint8Array((await bytes).bytes as ArrayBuffer)).toEqual(new Uint8Array([1, 255]))
    expect(asked).toEqual(['text', 'bytes'])
    // The same file at another line: the page stays and is told, once.
    const line = nextOn(port, 'file')
    v.rerender(<ViewFrame {...v.props} file={{ ...file, line: 40 }} />)
    expect(await line).toEqual({ t: 'file', line: 40 })
    port.close()
  })

  it('a_page_s_reads_are_bounded_and_end_with_it', async () => {
    const reads: { signal: AbortSignal; answer: (a: FileAnswer) => void }[] = []
    const file: PageFile = { generation: 1, name: 'a.bin', readOnly: false, read: (_f, signal) => new Promise((answer) => reads.push({ signal, answer })), drawn: () => {} }
    const v = await mount({ file })
    const port = await handshake(v.iframe()!)
    const over = nextOn(port, 'read')
    for (let id = 1; id <= MAX_READS + 1; id++) port.postMessage({ t: 'read', id, form: 'bytes' })
    expect(await over).toMatchObject({ id: MAX_READS + 1, error: { code: 'limited' } })
    expect(reads).toHaveLength(MAX_READS)
    // One the page gave up on is not answered any more, and makes room only once it has ended.
    port.postMessage({ t: 'cancel', id: 1 })
    await vi.waitFor(() => expect(reads[0]!.signal.aborted).toBe(true))
    const still = nextOn(port, 'read')
    port.postMessage({ t: 'read', id: 10, form: 'bytes' })
    expect(await still).toMatchObject({ id: 10, error: { code: 'limited' } })
    expect(reads).toHaveLength(MAX_READS)
    const next = nextOn(port, 'read')
    reads[0]!.answer({ text: 'late' })
    reads[1]!.answer({ text: 'two' })
    expect(await next).toEqual({ t: 'read', id: 2, text: 'two' })
    port.postMessage({ t: 'read', id: 11, form: 'bytes' })
    await vi.waitFor(() => expect(reads).toHaveLength(MAX_READS + 1))
    v.unmount()
    expect(reads.slice(2).every((r) => r.signal.aborted)).toBe(true)
    port.close()
  })

  it('what_a_page_typed_goes_to_the_file_it_was_opened_for_and_no_other', async () => {
    const heard: string[] = []
    const opened = (name: string): PageFile => ({
      generation: 1,
      name,
      readOnly: false,
      read: async () => ({ text: 'hi', at: 7 }),
      open: () => ({ edited: (text, at) => void heard.push(`${name} ${text} ${at}`), save: (asked, sure) => void heard.push(`${name} save ${asked}${sure ? ' surely' : ''}`), end: () => void heard.push(`${name} end`) }),
      drawn: () => {},
    })
    const person = { isActive: false, hasBeenActive: true }
    const v = await mount({ file: opened('a.md'), activation: { userActivation: person } as unknown as Pick<Navigator, 'userActivation'> })
    const port = await handshake(v.iframe()!)
    // The page says the person asked, and they did nothing: it saves, and accepts no draft for them.
    port.postMessage({ t: 'save', asked: true })
    await vi.waitFor(() => expect(heard).toEqual(['a.md save false']))
    heard.length = 0
    person.isActive = true
    v.iframe()!.focus()
    port.postMessage({ t: 'edited', text: 'mine', at: 7 })
    port.postMessage({ t: 'save', asked: true })
    // Not a text, no number, no word on who asked: nothing of it counts.
    for (const m of [{ t: 'edited', text: 5, at: 7 }, { t: 'edited', text: 'x' }, { t: 'edited', text: 'x', at: -1 }, { t: 'save' }]) port.postMessage(m)
    await vi.waitFor(() => expect(heard).toEqual(['a.md mine 7', 'a.md save true']))
    v.rerender(<ViewFrame {...v.props} file={opened('b.md')} />)
    port.postMessage({ t: 'edited', text: 'mine 2', at: 7 })
    await vi.waitFor(() => expect(heard.at(-1)).toBe('a.md mine 2 7'))
    // Sent as the page goes: it still comes, and nothing else of it does.
    v.unmount()
    expect(heard.at(-1)).toBe('a.md end')
    port.postMessage({ t: 'dirty', dirty: true })
    port.postMessage({ t: 'edited', text: 'last', at: 7 })
    await vi.waitFor(() => expect(heard.at(-1)).toBe('a.md last 7'))
    expect(v.calls).not.toContain('dirty')
    port.close()
  })

  it('the act that opened a file is none in its page: a draft is accepted only by one made after the page had the keys', async () => {
    const heard: string[] = []
    const file: PageFile = {
      generation: 1,
      name: 'a.md',
      readOnly: false,
      read: async () => ({ text: 'hi', at: 1 }),
      open: () => ({ edited: () => {}, save: (asked, sure) => void heard.push(`${asked} ${sure}`), end: () => {} }),
      drawn: () => {},
    }
    let now = 1_000_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const elsewhere = document.createElement('button')
    document.body.append(elsewhere)
    try {
      // The Enter that opened the file still activates the window, and gave the page the keys.
      const v = await mount({ file, activation: { userActivation: { isActive: true, hasBeenActive: true } } as unknown as Pick<Navigator, 'userActivation'> })
      const port = await handshake(v.iframe()!)
      const asks = async (says: string) => {
        port.postMessage({ t: 'save', asked: true })
        await vi.waitFor(() => expect(heard.splice(0)).toEqual([says]))
      }
      v.iframe()!.focus()
      await asks('true false')
      now += ACTIVE_MS
      await asks('true false')
      now += 1
      await asks('true true')
      // The keys went elsewhere, and came back by a click there.
      elsewhere.focus()
      v.iframe()!.focus()
      await asks('true false')
      now += ACTIVE_MS + 1
      await asks('true true')
      port.close()
    } finally {
      clock.mockRestore()
      elsewhere.remove()
    }
  })

  it('a page that read its file’s bytes is told when the disk has others, once for each', async () => {
    let revision = 'r1'
    const file: PageFile = { generation: 1, name: 'a.png', readOnly: true, revision, read: async () => ({ bytes: new ArrayBuffer(1), revision }), drawn: () => {} }
    const v = await mount({ file })
    const port = await handshake(v.iframe()!)
    const told: string[] = []
    port.addEventListener('message', (e: MessageEvent) => void (['bytes', 'read', 'done'].includes(e.data.t) && told.push(e.data.t)))
    port.start()
    const disk = async (r: string) => {
      v.rerender(<ViewFrame {...v.props} file={{ ...file, revision: r }} />)
      await act(async () => void (await new Promise((done) => setTimeout(done, 10))))
      return told.splice(0)
    }
    expect(await disk('r2')).toEqual([])
    revision = 'r3'
    port.postMessage({ t: 'read', id: 1, form: 'bytes' })
    await vi.waitFor(() => expect(told.splice(0)).toEqual(['read']))
    // The window hears of the version the page has already.
    expect(await disk('r3')).toEqual([])
    expect(await disk('r4')).toEqual(['bytes'])
    expect(await disk('r4')).toEqual([])
    expect(await disk('r5')).toEqual(['bytes'])
    port.close()
  })

  it('a_page_is_opened_anew_when_its_file_can_be_changed_now', async () => {
    const file: PageFile = { generation: 1, name: 'a.md', readOnly: true, read: async () => ({ text: 'hi' }), drawn: () => {} }
    const v = await mount({ file })
    const first = v.iframe()!
    ;(await handshake(first)).close()
    v.rerender(<ViewFrame {...v.props} file={{ ...file, revision: 'r2' }} />)
    await act(async () => {})
    expect(v.iframe()).toBe(first)
    v.rerender(<ViewFrame {...v.props} file={{ ...file, readOnly: false }} />)
    await act(async () => {})
    expect(v.calls).toContain('detach')
    expect(v.iframe()).not.toBe(first)
    const port = await handshake(v.iframe()!)
    expect(await nextOn(port, 'init')).toMatchObject({ file: { name: 'a.md', readOnly: false } })
    port.close()
  })

  it('a_page_is_asked_for_what_is_typed_in_it_and_never_waited_for_once_it_is_gone', async () => {
    let side: PageSide | null = null
    const file: PageFile = { generation: 1, name: 'a.md', readOnly: false, read: async () => ({ text: 'hi', at: 1 }), open: (p) => ((side = p), { edited: () => {}, save: () => {}, end: () => {} }), drawn: () => {} }
    const v = await mount({ file })
    const port = await handshake(v.iframe()!)
    const change = nextOn(port, 'change')
    side!.change('new', 2)
    expect(await change).toEqual({ t: 'change', text: 'new', at: 2 })
    const flush = nextOn(port, 'flush')
    const done = side!.flush()
    port.postMessage({ t: 'flushed', id: (await flush).id })
    await done
    // Its pane closes: nothing more is typed in it, and the window has the keys.
    const el = v.iframe()!
    el.focus()
    expect(document.activeElement).toBe(el)
    act(() => side!.hold(true))
    expect(el.inert).toBe(true)
    expect(document.activeElement).not.toBe(el)
    act(() => side!.hold(false))
    expect(el.inert).toBe(false)
    const last = side!.flush()
    v.unmount()
    await last
    await side!.flush()
    port.close()
  })

  it('a page gets what lies near its file, and hears of a refusal; a cancel and its end take the asks back', async () => {
    const n = nearby()
    const v = await mount({ file: n.file })
    const port = await handshake(v.iframe()!)
    const say = async (m: object) => {
      const before = n.asked.length
      port.postMessage(m)
      await vi.waitFor(() => expect(n.asked).toHaveLength(before + 1))
      return n.asked.at(-1)!
    }
    const picture = await say({ t: 'picture', id: 1, path: 'a.png' })
    expect([picture.what, picture.with]).toEqual(['picture', ['a.png']])
    let got = nextOn(port, 'read')
    picture.answer({ bytes: new Uint8Array([7]).buffer, type: 'image/png' } as never)
    const { bytes, ...rest } = await got
    expect([rest, new Uint8Array(bytes as ArrayBuffer)]).toEqual([{ t: 'read', id: 1, type: 'image/png' }, new Uint8Array([7])])

    const none = await say({ t: 'picture', id: 2, path: 'b.png' })
    got = nextOn(port, 'read')
    none.answer({ error: { code: 'failed', reason: 'notFound' } } as never)
    expect(await got).toEqual({ t: 'read', id: 2, error: { code: 'failed', reason: 'notFound' } })

    const which = await say({ t: 'hasFiles', id: 3, paths: ['a'] })
    got = nextOn(port, 'read')
    which.answer({ there: [true] } as never)
    expect(await got).toEqual({ t: 'read', id: 3, there: [true] })

    const given = await say({ t: 'picture', id: 4, path: 'c.png' })
    const waits = await say({ t: 'picture', id: 5, path: 'd.png' })
    port.postMessage({ t: 'cancel', id: 4 })
    await vi.waitFor(() => expect(given.signal.aborted).toBe(true))
    expect(waits.signal.aborted).toBe(false)
    v.unmount()
    expect(waits.signal.aborted).toBe(true)
    port.close()
  })

  it('attack: a page takes back no question about its link, so that another would stand there; it goes with the page', async () => {
    const n = nearby()
    const v = await mount({ file: n.file, activation: { userActivation: { isActive: false, hasBeenActive: false } as UserActivation } })
    const port = await handshake(v.iframe()!)
    port.postMessage({ t: 'follow', id: 1, path: 'x.md' })
    await vi.waitFor(() => expect(n.asked).toHaveLength(1), 2000)
    port.postMessage({ t: 'cancel', id: 1 })
    port.postMessage({ t: 'picture', id: 2, path: 'a.png' })
    await vi.waitFor(() => expect(n.asked).toHaveLength(2))
    expect(n.asked[0]!.signal.aborted).toBe(false)
    v.unmount()
    expect(n.asked[0]!.signal.aborted).toBe(true)
    port.close()
  })

  it('attack: nor its question about a picture, so that the one under it would stand there; a picture of the person’s act it does', async () => {
    const n = nearby()
    const word = { isActive: false, hasBeenActive: false }
    const v = await mount({ file: n.file, activation: { userActivation: word as UserActivation } })
    const port = await handshake(v.iframe()!)
    const bytes = new Uint8Array([1]).buffer
    port.postMessage({ t: 'addPicture', id: 1, name: 'a.png', bytes })
    await vi.waitFor(() => expect(n.asked).toHaveLength(1), 2000)
    port.postMessage({ t: 'cancel', id: 1 })

    const off = guardFrameFocus()
    v.iframe()!.parentElement!.classList.add('vframe')
    word.isActive = true
    v.iframe()!.dispatchEvent(Object.assign(new Event('animationstart', { bubbles: true }), { animationName: 'al-pressed' }))
    port.postMessage({ t: 'addPicture', id: 2, name: 'b.png', bytes })
    await vi.waitFor(() => expect(n.asked).toHaveLength(2), 2000)
    expect(n.asked[1]!.with.at(-1), 'with an act').toBe(true)
    port.postMessage({ t: 'cancel', id: 2 })
    await vi.waitFor(() => expect(n.asked[1]!.signal.aborted).toBe(true))
    expect(n.asked[0]!.signal.aborted).toBe(false)
    off()
    v.unmount()
    expect(n.asked[0]!.signal.aborted).toBe(true)
    port.close()
  })

  it('a page has so many asks about what lies near its file at once, and none under a number that is taken', async () => {
    const n = nearby()
    const v = await mount({ file: n.file })
    const port = await handshake(v.iframe()!)
    const said: object[] = []
    port.addEventListener('message', (e) => void (e.data.t === 'read' && said.push(e.data)))
    port.start()
    const ask = (id: number) => port.postMessage({ t: 'picture', id, path: `${id}.png` })
    ask(1)
    ask(1)
    await vi.waitFor(() => expect(said).toEqual([tooMany(1)]))
    expect(n.asked).toHaveLength(1)
    for (let id = 2; id <= MAX_NEAR + 1; id++) ask(id)
    await vi.waitFor(() => expect(said).toEqual([tooMany(1), tooMany(MAX_NEAR + 1)]))
    expect(n.asked).toHaveLength(MAX_NEAR)
    // The first is still the one that its number takes back.
    port.postMessage({ t: 'cancel', id: 1 })
    await vi.waitFor(() => expect(n.asked[0]!.signal.aborted).toBe(true))
    n.asked[1]!.answer({ error: { code: 'failed' } } as never)
    await vi.waitFor(() => expect(said).toHaveLength(3))
    ask(2)
    await vi.waitFor(() => expect(n.asked).toHaveLength(MAX_NEAR + 1))
    v.unmount()
    expect(n.asked.at(-1)!.signal.aborted).toBe(true)
    port.close()
  })

  it('a link or a picture without the person’s click in the page is asked about; no picture for a file that is only shown', async () => {
    const n = nearby()
    const word = { isActive: false, hasBeenActive: false }
    const v = await mount({ file: n.file, activation: { userActivation: word as UserActivation } })
    let port = await handshake(v.iframe()!)
    const end = nextOn(port, 'done')
    port.postMessage({ t: 'follow', id: 1, path: 'x.md' })
    await vi.waitFor(() => expect(n.asked).toHaveLength(1), 2000)
    expect(n.asked[0]!.with, 'with no act').toEqual([{ path: 'x.md' }, false])
    n.asked[0]!.answer({ code: 'cancelled' } as never)
    expect(await end).toEqual({ t: 'done', id: 1, error: { code: 'cancelled' } })
    n.asked.length = 0
    const bytes = new Uint8Array([1]).buffer
    port.postMessage({ t: 'addPicture', id: 2, name: 'a.png', bytes })
    await vi.waitFor(() => expect(n.asked).toHaveLength(1), 2000)
    expect(n.asked[0]!.with.slice(0, 1)).toEqual(['a.png'])
    expect(n.asked[0]!.with.at(-1), 'with no act').toBe(false)
    const saved = nextOn(port, 'done')
    n.asked[0]!.answer({ path: 'images/a.png' } as never)
    expect(await saved).toEqual({ t: 'done', id: 2, path: 'images/a.png' })

    const off = guardFrameFocus()
    // Where the window's layer draws it.
    v.iframe()!.parentElement!.classList.add('vframe')
    word.isActive = true
    v.iframe()!.dispatchEvent(Object.assign(new Event('animationstart', { bubbles: true }), { animationName: 'al-pressed' }))
    port.postMessage({ t: 'follow', id: 3, path: 'x.md', line: 4, split: true })
    await vi.waitFor(() => expect(n.asked).toHaveLength(2))
    expect(n.asked[1]!.with).toEqual([{ path: 'x.md', line: 4, split: true }, true])
    off()
    const open = nextOn(port, 'done')
    n.asked[1]!.answer(null as never)
    expect(await open).toEqual({ t: 'done', id: 3 })
    port.close()

    v.rerender(<ViewFrame {...v.props} file={{ ...n.file, readOnly: true }} />)
    await act(async () => {})
    port = await handshake(v.iframe()!)
    const refused = nextOn(port, 'done')
    port.postMessage({ t: 'addPicture', id: 1, name: 'a.png', bytes })
    expect(await refused).toMatchObject({ error: { code: 'refused', reason: 'readOnly' } })
    expect(n.asked).toHaveLength(2)
    port.close()
  })

  it('a page has no more than a few pictures wait for the person, for the window holds each', async () => {
    const n = nearby()
    const v = await mount({ file: n.file, activation: { userActivation: { isActive: false, hasBeenActive: false } as UserActivation } })
    const port = await handshake(v.iframe()!)
    const said: { id: number; error?: { code: string } }[] = []
    port.addEventListener('message', (e) => void (e.data.t === 'done' && said.push(e.data)))
    port.start()
    const save = (id: number) => port.postMessage({ t: 'addPicture', id, name: 'a.png', bytes: new Uint8Array([1]).buffer })
    for (let id = 1; id <= MAX_SAVES + 1; id++) save(id)
    await vi.waitFor(() => expect(said).toMatchObject([{ id: MAX_SAVES + 1, error: { code: 'limited', reason: 'busy' } }]), 5000)
    expect(n.asked).toHaveLength(MAX_SAVES)
    n.asked[0]!.answer({ error: { code: 'cancelled' } } as never)
    await vi.waitFor(() => expect(said).toHaveLength(2))
    save(9)
    await vi.waitFor(() => expect(n.asked).toHaveLength(MAX_SAVES + 1), 2000)
    port.close()
  })

  it('what a page keeps comes to the next one of its file', async () => {
    const n = nearby()
    const v = await mount({ file: n.file })
    let port = await handshake(v.iframe()!)
    expect((await nextOn(port, 'init')).file).toEqual({ name: 'a.md', readOnly: false })
    port.postMessage({ t: 'keep', value: { mode: 'raw' } })
    port.postMessage({ t: 'keep', value: 'x'.repeat(2000) })
    await vi.waitFor(() => expect(n.kept).toEqual([{ mode: 'raw' }]))
    port.close()
    v.unmount()
    port = await handshake((await mount({ file: n.file })).iframe()!)
    expect((await nextOn(port, 'init')).file).toEqual({ name: 'a.md', readOnly: false, kept: { mode: 'raw' } })
    port.close()
  })

  it('also when the page goes right after it kept something: a connection drops at any moment', async () => {
    const n = nearby()
    // Also of a file that is only shown.
    const v = await mount({ file: { ...n.file, readOnly: true } })
    const port = await handshake(v.iframe()!)
    // The window waits for the press that brought the keys, and what the page says after waits with it.
    port.postMessage({ t: 'here', here: true })
    port.postMessage({ t: 'keep', value: 'last' })
    port.postMessage({ t: 'picture', id: 1, path: 'a.png' })
    v.unmount()
    await vi.waitFor(() => expect(n.kept).toEqual(['last']))
    expect(n.asked).toEqual([])
    port.close()
  })

  it('a view that is no file’s has none to read', async () => {
    const v = await mount()
    const port = await handshake(v.iframe()!)
    expect(await nextOn(port, 'init')).not.toHaveProperty('file')
    const answer = nextOn(port, 'read')
    port.postMessage({ t: 'read', id: 1, form: 'text' })
    expect(await answer).toMatchObject({ error: { code: 'unavailable' } })
    const near = nextOn(port, 'read')
    port.postMessage({ t: 'picture', id: 2, path: 'a.png' })
    expect(await near).toMatchObject({ id: 2, error: { code: 'unavailable' } })
    port.close()
  })

  it('backend down: the page stays, out of reach, under a strip that says why', async () => {
    const started: string[] = []
    const v = await mount({ backend: 'stopped', onStart: () => void started.push('start') })
    expect(v.iframe()!.inert).toBe(true)
    expect(screen.getByText('Reviewer stopped')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Start again' }))
    expect(started).toEqual(['start'])
  })

  it('Esc from core’s chrome: a page that does not answer counts as not using it', async () => {
    vi.useFakeTimers()
    try {
      const v = await mount({ escWait: 200 })
      // No page holds the port: nothing to ask.
      const answer = v.handle()!.escape()
      vi.advanceTimersByTime(200)
      expect(await answer).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

const deps = (copyOk = true) => {
  const done: string[] = []
  const d: EffectDeps = {
    openLink: async (url) => void done.push(`open ${url}`),
    copy: async (text) => (done.push(`copy ${text}`), copyOk),
  }
  return { d, done }
}

describe('what a page asks the client to do', () => {
  const open: Act = { kind: 'open', url: 'https://example.com/pr/1' }

  it('an_effect_without_a_click_asks', async () => {
    const { d, done } = deps()
    const asked: Act[] = []
    expect(await runAct(open, false, async (a) => (asked.push(a), false), d)).toEqual({ code: 'refused', reason: 'noGesture' })
    expect(asked).toEqual([open])
    expect(done).toEqual([])
    expect(await runAct(open, false, async () => true, d)).toBeNull()
    expect(done).toEqual(['open https://example.com/pr/1'])
  })

  it('right after a click it happens at once', async () => {
    const { d, done } = deps()
    expect(await runAct(open, true, async () => expect.fail('asked'), d)).toBeNull()
    expect(done).toEqual(['open https://example.com/pr/1'])
  })

  it('only web and mail links open', async () => {
    const { d, done } = deps()
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'agentloft-app://x', 'not a url'])
      expect(await runAct({ kind: 'open', url }, true, async () => true, d)).toEqual({ code: 'refused', reason: 'notAllowed' })
    expect(done).toEqual([])
  })

  it('a copy the engine refused in the click asks once, and copies in that click', async () => {
    const { d, done } = deps(false)
    let asks = 0
    expect(await runAct({ kind: 'copy', text: 'x' }, true, async () => (asks++, true), d)).toEqual({ code: 'refused', reason: 'noGesture' })
    expect(asks).toBe(1)
    expect(done).toEqual(['copy x', 'copy x'])
  })
})
