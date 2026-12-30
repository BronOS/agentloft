import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveClient, Session } from '../session/session.ts'
import { focus as keysAt } from './focus.ts'
import { focusNow, focusTerminal, inputPieces, INPUT_MAX, oneKey, openedHere, PATIENCE_MS, TerminalView, viewportHint } from './TerminalView.tsx'
import { fakeClient } from './visible.test.ts'
import { ProtocolError } from '@agentloft/sdk/client.ts'

// xterm.js needs a real canvas and layout; the view's logic is tested around a stand-in.
const keys = vi.hoisted(() => ({ send: (_data: string) => {}, focus: 0 }))
vi.mock('./xterm.ts', () => ({
  createXterm: () => ({
    snapshot: vi.fn(),
    output: vi.fn(),
    resize: vi.fn(),
    clear: vi.fn(),
    renew: vi.fn(),
    measure: () => ({ cols: 90, rows: 30 }),
    setLook: vi.fn(() => Promise.resolve()),
    onInput: (send: (data: string) => void) => void (keys.send = send),
    onKey: vi.fn(),
    focus: () => void keys.focus++,
    blur: vi.fn(),
    seen: vi.fn(),
    dispose: vi.fn(),
  }),
}))

class NoResize {
  observe() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', NoResize)
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => queueMicrotask(cb))
})
const frame = () => act(async () => {})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function fakeSession(client: LiveClient) {
  const listeners = new Set<(c: LiveClient | null) => void>()
  let current: LiveClient | null = client
  return {
    get client() {
      return current
    },
    onClient: (l: (c: LiveClient | null) => void) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    call: (m: string, p: unknown) =>
      current ? (current.call as (m: string, p: unknown) => Promise<unknown>)(m, p) : Promise.reject(new Error('not connected')),
    /** The connection drops (null) or a new one is up. */
    connect(c: LiveClient | null) {
      current = c
      for (const l of listeners) l(c)
    },
  } as unknown as Session & { connect(c: LiveClient | null): void }
}

const tab = (over: Partial<TabInfo> = {}): TabInfo => ({
  terminal: 3,
  project: 'p1',
  title: 'pnpm dev',
  kind: 'command',
  argv: ['pnpm', 'dev'],
  run: 1,
  state: { kind: 'running' },
  ...over,
})

const look = { theme: 'hearth', scheme: 'light' } as const

function view(t: TabInfo, owner = true, connection = 7, before?: (f: ReturnType<typeof fakeClient>) => void) {
  const f = fakeClient(connection)
  before?.(f)
  const session = fakeSession(f.client)
  const props = { session, owner, active: true, look, settings: null, folder: '/code/harbor' }
  const r = render(<TerminalView {...props} tab={t} />)
  return { f, session, rerender: (n: TabInfo) => r.rerender(<TerminalView {...props} tab={n} />) }
}

/** A promise the test settles. */
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const answerOf = (m: string) => Promise.resolve(m === 'terminal.attach' ? { cols: 80, rows: 24, chunk: 0, owner: null } : {})

function attachSize(f: ReturnType<typeof view>['f']) {
  const a = f.calls.find((c) => c.method === 'terminal.attach')!.params as { cols: number; rows: number }
  return { cols: a.cols, rows: a.rows }
}

const fits = (f: ReturnType<typeof view>['f']) => f.calls.filter((c) => c.method === 'terminal.fit').length
const ownedBy = (owner: number | null) => (f: ReturnType<typeof fakeClient>) =>
  f.answerWith((m) => Promise.resolve(m === 'terminal.attach' ? { cols: 60, rows: 24, chunk: 0, owner } : {}))

describe('TerminalView', () => {
  it('a stopped tab shows Run again, which calls terminal.restart, and is not attached', async () => {
    const { f } = view(tab({ state: { kind: 'stopped' } }))
    expect(screen.getByText('pnpm dev stopped when agentloft restarted')).toBeTruthy()
    expect(screen.getByText('Run again starts pnpm dev in this tab.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }))
    await act(async () => {})
    expect(f.calls.map((c) => c.method)).toEqual(['terminal.restart'])
    expect(f.calls[0]!.params).toEqual({ terminal: 3 })
  })

  it('a refused Run again says why in the tab’s notice, leaves a new session to the agent’s note, and goes once it runs', async () => {
    // A session the agent has no note about (a failed resume has its own notice, with Resume again).
    const agent = { agent: 'qa', label: 'QA stand-in', mark: 'Q', status: 'unknown', isolated: false, queued: 0, freshOffer: true, why: 'noSession' } as NonNullable<TabInfo['agent']>
    const t = tab({ kind: 'agent', argv: null, title: 'rate limiter', state: { kind: 'exited', code: 1 } as TabInfo['state'], agent })
    const { f, rerender } = view(t, true, 7, (c) =>
      c.answerWith((m, p) => (m === 'terminal.restart' && !(p as { fresh?: boolean }).fresh ? Promise.reject(new Error("failed: the agent's adapter: resume was told to fail")) : answerOf(m))),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }))
    await frame()
    expect(screen.queryByText('This terminal cannot be shown right now')).toBeNull()
    expect(screen.getByText('rate limiter did not run again')).toBeTruthy()
    expect(screen.getByText(/resume was told to fail/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Start a new session' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }))
    await frame()
    expect(f.calls.filter((c) => c.method === 'terminal.restart').map((c) => c.params)).toEqual([{ terminal: 3 }, { terminal: 3 }])
    rerender({ ...t, run: 2, state: { kind: 'running' } })
    await frame()
    expect(screen.queryByText('rate limiter did not run again')).toBeNull()
  })

  it('a refused Run again stays with its own tab: the next tab shown in the same pane, at the same run, is not told it', async () => {
    const agent = { agent: 'qa', label: 'QA stand-in', mark: 'Q', status: 'exited', isolated: false, queued: 0, freshOffer: false } as NonNullable<TabInfo['agent']>
    const a = tab({ kind: 'agent', argv: null, title: 'rate limiter', state: { kind: 'exited', code: 1 } as TabInfo['state'], agent })
    const b = { ...a, terminal: 4, title: 'parser' }
    const { rerender } = view(a, true, 7, (c) =>
      c.answerWith((m) => (m === 'terminal.restart' ? Promise.reject(new Error('failed: the agent could not start')) : answerOf(m))),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }))
    await frame()
    expect(screen.getByText('rate limiter did not run again')).toBeTruthy()
    rerender(b)
    await frame()
    expect(screen.queryByText(/did not run again/)).toBeNull()
    expect(screen.queryByText(/could not start/)).toBeNull()
    rerender(a)
    await frame()
    expect(screen.getByText('rate limiter did not run again')).toBeTruthy()
  })

  it('a run change re-attaches', async () => {
    const { f, rerender } = view(tab())
    await act(async () => {})
    expect(f.attaches()).toEqual([3])
    vi.useFakeTimers()
    try {
      rerender(tab({ run: 2 }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
    } finally {
      vi.useRealTimers()
    }
    expect(f.attaches()).toEqual([3, 3])
  })

  it('an exited tab offers Run again and Close tab, and keeps its screen attached', async () => {
    const { f } = view(tab({ state: { kind: 'exited', code: 1, closed: false } }))
    await act(async () => {})
    expect(screen.getByText('pnpm dev exited (code 1)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close tab' }))
    expect(f.attaches()).toEqual([3])
    expect(f.calls.at(-1)).toEqual({ method: 'terminal.close', params: { terminal: 3 } })
  })

  it('an agent that exited after a session offers Start a new session beside Run again, unless its own note does', async () => {
    const agent = { agent: 'qa', label: 'QA stand-in', mark: 'Q', status: 'exited', isolated: false, queued: 0, freshOffer: true } as NonNullable<TabInfo['agent']>
    const t = tab({ kind: 'agent', argv: null, title: 'rate limiter', state: { kind: 'exited', code: 0, closed: false } as TabInfo['state'], agent })
    const { f, rerender } = view(t)
    await frame()
    expect(screen.getByText('rate limiter exited (code 0)')).toBeTruthy()
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Run again', 'Start a new session', 'Close tab'])
    fireEvent.click(screen.getByRole('button', { name: 'Start a new session' }))
    await frame()
    expect(f.calls.at(-1)).toEqual({ method: 'terminal.restart', params: { terminal: 3, fresh: true } })
    // A failed resume's note offers it already: once is enough.
    rerender({ ...t, agent: { ...agent, why: 'resumeFailed' } })
    await frame()
    expect(screen.queryByRole('button', { name: 'Start a new session' })).toBeNull()
    // With no session to start afresh from, there is nothing to offer.
    rerender({ ...t, agent: { ...agent, freshOffer: false } })
    await frame()
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Run again', 'Close tab'])
  })

  it('a failed resume is one notice, the agent’s own: the tab’s “exited (code 4)” does not stack under it', async () => {
    const agent = { agent: 'qa', label: 'QA stand-in', mark: 'Q', status: 'exited', isolated: false, queued: 0, freshOffer: true, why: 'resumeFailed' } as NonNullable<TabInfo['agent']>
    const t = tab({ kind: 'agent', argv: null, title: 'rate limiter', state: { kind: 'exited', code: 4, closed: false } as TabInfo['state'], agent })
    const { rerender } = view(t)
    await frame()
    expect(screen.queryByText(/exited \(code 4\)/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull()
    // Any other ended run keeps the tab's notice.
    const { why: _why, ...plain } = agent
    void _why
    rerender({ ...t, agent: plain })
    await frame()
    expect(screen.getByText('rate limiter exited (code 4)')).toBeTruthy()
  })

  it('a guest, who gets no agent notes, still sees that a failed resume exited', async () => {
    const agent = { agent: 'qa', label: 'QA stand-in', mark: 'Q', status: 'exited', isolated: false, queued: 0, freshOffer: true, why: 'resumeFailed' } as NonNullable<TabInfo['agent']>
    view(tab({ kind: 'agent', argv: null, title: 'rate limiter', state: { kind: 'exited', code: 4, closed: false } as TabInfo['state'], agent }), false)
    await frame()
    expect(screen.getByText('rate limiter exited (code 4)')).toBeTruthy()
  })

  it('a guest gets no Run again', () => {
    view(tab({ state: { kind: 'stopped' } }), false)
    expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull()
  })

  it('another window owns the size: Fit takes it', async () => {
    const { f } = view(tab(), true, 7)
    await act(async () => {}) // the attach's own size first
    f.answerWith(() => Promise.resolve({}))
    await act(async () => {
      f.emit('terminal.size', { terminal: 3, cols: 120, rows: 40, owner: 9 })
    })
    expect(screen.getByText('This terminal is 120×40, set by another window. Fit it to this one?')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Fit to this screen' }))
    expect(f.calls.at(-1)).toEqual({ method: 'terminal.fit', params: { terminal: 3 } })
    await act(async () => {
      f.emit('terminal.size', { terminal: 3, cols: 90, rows: 30, owner: 7 })
    })
    expect(screen.queryByText(/set by another window/)).toBeNull()
  })

  it('a guest who types is told the terminal is read only, and nothing is sent', async () => {
    const { f } = view(tab(), false)
    await act(async () => {})
    const pane = document.querySelector('.pane')!
    fireEvent.keyDown(pane, { key: 'Shift' })
    expect(screen.queryByText('Read only')).toBeNull()
    fireEvent.keyDown(pane, { key: 'a' })
    expect(screen.getByText('Read only')).toBeTruthy()
    expect(f.calls.filter((c) => c.method === 'terminal.input')).toEqual([])
  })

  describe('sizing', () => {
    let size = { w: 0, h: 0 }
    beforeEach(() => {
      size = { w: 0, h: 0 }
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => size.w)
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => size.h)
      Object.assign(viewportHint, { cols: 100, rows: 30 })
      openedHere.clear()
    })
    afterEach(() => vi.restoreAllMocks())

    it('a pane with no size yet is not measured: the attach offers the last good size, and keeps it', async () => {
      const { f } = view(tab())
      await act(async () => {})
      expect(attachSize(f)).toEqual({ cols: 100, rows: 30 })
      expect(viewportHint).toEqual({ cols: 100, rows: 30 })
    })

    it('a laid-out pane is measured', async () => {
      size = { w: 800, h: 600 }
      const { f } = view(tab())
      await act(async () => {})
      expect(attachSize(f)).toEqual({ cols: 90, rows: 30 })
      expect(viewportHint).toEqual({ cols: 90, rows: 30 })
    })

    it('a tab this page opened takes the size on its first attach; another tab does not', async () => {
      size = { w: 800, h: 600 }
      openedHere.add(3)
      const { f, rerender } = view(tab())
      await act(async () => {})
      expect(f.calls.filter((c) => c.method === 'terminal.fit').map((c) => c.params)).toEqual([{ terminal: 3 }])
      expect(openedHere.has(3)).toBe(false)
      rerender(tab({ run: 2 }))
      await act(async () => {})
      expect(f.calls.filter((c) => c.method === 'terminal.fit')).toHaveLength(1)
    })

    describe('of a tab whose size nobody owns', () => {
      let here = { focus: true, visible: true }
      /** The window's word that the pane's place changed, once the 100 ms it waits are over. */
      let moved: () => Promise<void>
      let room = 700
      beforeEach(() => {
        size = { w: 800, h: 600 }
        here = { focus: true, visible: true }
        room = 700
        vi.spyOn(document, 'hasFocus').mockImplementation(() => here.focus)
        vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (here.visible ? 'visible' : 'hidden'))
        // The view's own box is the pane's and the notices' above it.
        vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
          return this.matches('.cb') ? room : size.h
        })
        vi.stubGlobal(
          'ResizeObserver',
          class {
            constructor(cb: () => void) {
              moved = () =>
                act(async () => {
                  cb()
                  await vi.advanceTimersByTimeAsync(120)
                })
            }
            observe() {}
            disconnect() {}
          },
        )
      })

      it('the window the person is in takes it by showing the tab, once', async () => {
        const { f, rerender } = view(tab(), true, 7, ownedBy(null))
        await frame()
        expect(f.calls.map((c) => c.method)).toEqual(['terminal.attach', 'terminal.fit'])
        await act(async () => f.emit('terminal.size', { terminal: 3, cols: 90, rows: 30, owner: 7 }))
        await moved()
        expect(fits(f)).toBe(1)
        rerender(tab({ terminal: 4 }))
        await act(async () => void (await vi.advanceTimersByTimeAsync(200)))
        expect(f.calls.at(-1)).toEqual({ method: 'terminal.fit', params: { terminal: 4, ifUnowned: true } })
        expect(fits(f)).toBe(2)
      })

      it('a window in the background or out of sight takes nothing, nor when the person comes back to it', async () => {
        for (const away of [{ focus: false, visible: true }, { focus: true, visible: false }]) {
          here = away
          const { f } = view(tab(), true, 7, ownedBy(null))
          await frame()
          await moved()
          here = { focus: true, visible: true }
          await moved()
          expect(fits(f)).toBe(0)
          cleanup()
        }
      })

      it('one that another window owns is not taken, nor when that window lets go', async () => {
        const { f } = view(tab(), true, 7, ownedBy(9))
        await frame()
        await moved()
        expect(screen.getByText('Sized for another screen')).toBeTruthy()
        await act(async () => f.emit('terminal.size', { terminal: 3, cols: 60, rows: 24, owner: null }))
        // The notice goes, and the pane under it grows.
        size.h += 40
        await moved()
        expect(fits(f)).toBe(0)
        // The person makes room for it.
        room += 200
        await moved()
        expect(fits(f)).toBe(1)
      })

      it('a new connection alone takes nothing', async () => {
        here.focus = false
        const { f, session } = view(tab(), true, 7, ownedBy(null))
        await frame()
        await moved()
        here.focus = true
        await act(async () => session.connect(null))
        // A word about the lost connection, for as long as it lasts.
        room -= 30
        await moved()
        const next = fakeClient(8)
        ownedBy(null)(next)
        await act(async () => session.connect(next.client))
        room += 30
        await moved()
        expect(next.attaches()).toEqual([3])
        expect(fits(f) + fits(next)).toBe(0)
      })

      it('a guest’s window never does', async () => {
        const { f } = view(tab(), false, 7, ownedBy(null))
        await frame()
        room += 100
        await moved()
        expect(fits(f)).toBe(0)
      })
    })

    it('a guest never takes the size', async () => {
      size = { w: 800, h: 600 }
      openedHere.add(3)
      const { f } = view(tab(), false)
      await act(async () => {})
      expect(f.calls.filter((c) => c.method === 'terminal.fit')).toEqual([])
    })
  })

  it('keys typed during a switch wait for the tab on screen, not the one still attached', async () => {
    const { f, rerender } = view(tab({ terminal: 3 }))
    await act(async () => {})
    const inputs = () => f.calls.filter((c) => c.method === 'terminal.input').map((c) => c.params)
    vi.useFakeTimers()
    try {
      rerender(tab({ terminal: 4, title: 'zsh' }))
      keys.send('l')
      keys.send('s')
      await act(async () => {})
      // Not to the old tab, and not before the new one is attached (the daemon would refuse it).
      expect(inputs()).toEqual([])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
    } finally {
      vi.useRealTimers()
    }
    expect(f.attaches()).toEqual([3, 4])
    expect(inputs()).toEqual([{ terminal: 4, data: 'ls' }])
    keys.send('\r')
    expect(inputs()).toEqual([{ terminal: 4, data: 'ls' }, { terminal: 4, data: '\r' }])
  })

  it('a mouse moved over the tab before is no input of the tab that comes', async () => {
    const { f, rerender } = view(tab({ terminal: 3 }))
    await act(async () => {})
    const inputs = () => f.calls.filter((c) => c.method === 'terminal.input').map((c) => c.params)
    vi.useFakeTimers()
    try {
      rerender(tab({ terminal: 4, title: 'zsh' }))
      // Its program still has the mouse on the text that is drawn.
      keys.send('\x1b[<35;1;10M')
      keys.send('l')
      keys.send('\x1b[<35;2;10M')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      // Attached, and its screen has not come: what is drawn is not its program's yet.
      keys.send('\x1b[<35;3;10M')
    } finally {
      vi.useRealTimers()
    }
    await act(async () => {})
    expect(inputs()).toEqual([{ terminal: 4, data: 'l' }])
  })

  it('keys typed right after Run again wait for the new run, not the old one the daemon let go', async () => {
    const { f, rerender } = view(tab({ terminal: 3, run: 1 }))
    await act(async () => {})
    const inputs = () => f.calls.filter((c) => c.method === 'terminal.input').map((c) => c.params)
    vi.useFakeTimers()
    try {
      rerender(tab({ terminal: 3, run: 2 }))
      keys.send('make\r')
      await act(async () => {})
      expect(inputs()).toEqual([])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
    } finally {
      vi.useRealTimers()
    }
    expect(f.attaches()).toEqual([3, 3])
    expect(inputs()).toEqual([{ terminal: 3, data: 'make\r' }])
  })

  it("keys held for the new tab survive the previous tab's late attach answer", async () => {
    const late = deferred()
    const { f, rerender } = view(tab({ terminal: 3 }), true, 7, (fc) =>
      fc.answerWith((m, p) => ((p as { terminal?: number }).terminal === 3 && m === 'terminal.attach' ? late.promise.then(() => answerOf(m)) : answerOf(m))),
    )
    const inputs = () => f.calls.filter((c) => c.method === 'terminal.input').map((c) => c.params)
    vi.useFakeTimers()
    try {
      rerender(tab({ terminal: 4, title: 'zsh' }))
      keys.send('ab')
      // Tab 3's attach answers now, while the switch to 4 still waits.
      late.resolve()
      await act(async () => {})
      expect(inputs()).toEqual([])
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
    } finally {
      vi.useRealTimers()
    }
    expect(inputs()).toEqual([{ terminal: 4, data: 'ab' }])
  })

  it('a paste over the daemon limit goes in pieces of at most 64 KiB of UTF-8, in order', async () => {
    const { f } = view(tab({ terminal: 3 }))
    await act(async () => {})
    const paste = 'a'.repeat(70_000) + 'ж'.repeat(40_000) + '🙂'.repeat(20_000)
    keys.send(paste)
    const sent = () => f.calls.filter((c) => c.method === 'terminal.input').map((c) => (c.params as { data: string }).data)
    // One piece at a time: the next goes once the last is answered.
    expect(sent()).toHaveLength(1)
    await act(async () => {})
    expect(sent().length).toBeGreaterThan(1)
    expect(sent().join('')).toBe(paste)
    for (const piece of sent()) expect(new TextEncoder().encode(piece).length).toBeLessThanOrEqual(INPUT_MAX)
  })

  it('a piece refused while the program catches up is sent again: a long paste to a slow reader arrives whole', async () => {
    let n = 0
    const { f } = view(tab({ terminal: 3 }), true, 7, (fc) =>
      fc.answerWith((m) =>
        m === 'terminal.input' && ++n === 2 ? Promise.reject(new ProtocolError('inputFull', 'the program is not reading its input')) : answerOf(m),
      ),
    )
    await act(async () => {})
    const accepted = () => f.calls.filter((c) => c.method === 'terminal.input').map((c) => (c.params as { data: string }).data)
    const paste = 'x'.repeat(4 * INPUT_MAX) + '\r'
    vi.useFakeTimers()
    try {
      keys.send(paste)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500)
      })
    } finally {
      vi.useRealTimers()
    }
    // The refused second piece was tried again; the program got all of it, in order, once each.
    const sent = accepted()
    expect(sent.slice(0, 1).concat(sent.slice(2)).join('')).toBe(paste)
    expect(sent[1]).toBe(sent[2])
    expect(screen.queryByText(/cut short/)).toBeNull()
  })

  it('a long paste the program stops reading is cut short at the refused piece, with a word, never with a gap', async () => {
    let n = 0
    const { f } = view(tab({ terminal: 3 }), true, 7, (fc) =>
      fc.answerWith((m) =>
        m === 'terminal.input' && ++n >= 2 ? Promise.reject(new ProtocolError('inputFull', 'the program is not reading its input')) : answerOf(m),
      ),
    )
    await act(async () => {})
    const sent = () => f.calls.filter((c) => c.method === 'terminal.input').map((c) => (c.params as { data: string }).data)
    vi.useFakeTimers()
    try {
      keys.send('x'.repeat(4 * INPUT_MAX))
      keys.send('\r')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PATIENCE_MS + 500)
      })
    } finally {
      vi.useRealTimers()
    }
    // From here the program reads again.
    n = -1_000
    // The first piece went; the second was refused until patience ran out, and nothing after it went: not the rest,
    // not the Enter.
    expect(new Set(sent().slice(1))).toEqual(new Set(['x'.repeat(INPUT_MAX)]))
    expect(screen.getByText('Paste cut short: the program is not reading its input')).toBeTruthy()
    // Typing again goes through and takes the word away.
    await act(async () => keys.send('q'))
    expect(sent().at(-1)).toBe('q')
    expect(screen.queryByText(/cut short/)).toBeNull()
  })

  it("keys typed at a tab that never attached do not run there when the person comes back to it", async () => {
    const slow = deferred()
    const { f, rerender } = view(tab({ terminal: 3 }), true, 7, (fc) =>
      fc.answerWith((m, p) => ((p as { terminal?: number }).terminal === 4 && m === 'terminal.attach' ? slow.promise.then(() => answerOf(m)) : answerOf(m))),
    )
    await act(async () => {})
    const inputs = () => f.calls.filter((c) => c.method === 'terminal.input').map((c) => c.params)
    vi.useFakeTimers()
    try {
      rerender(tab({ terminal: 4, title: 'deploy' }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      keys.send('make deploy\r')
      // They give up on 4 and go back to 3, then return to 4, whose attach finally answers.
      rerender(tab({ terminal: 3 }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      rerender(tab({ terminal: 4, title: 'deploy' }))
      slow.resolve()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
    } finally {
      vi.useRealTimers()
    }
    expect(inputs()).toEqual([])
  })

  it('keys typed at a tab whose attach failed never run there later', async () => {
    let failing = true
    const { f, rerender } = view(tab({ terminal: 3 }), true, 7, (fc) =>
      fc.answerWith((m, p) =>
        (p as { terminal?: number }).terminal === 4 && m === 'terminal.attach' && failing
          ? Promise.reject(new ProtocolError('failed', 'no such terminal'))
          : answerOf(m),
      ),
    )
    await act(async () => {})
    const inputs = () => f.calls.filter((c) => c.method === 'terminal.input').map((c) => c.params)
    vi.useFakeTimers()
    try {
      rerender(tab({ terminal: 4, title: 'deploy' }))
      keys.send('make deploy\r')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      // The person goes to 3 and back to 4, which attaches now.
      failing = false
      rerender(tab({ terminal: 3 }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      rerender(tab({ terminal: 4, title: 'deploy' }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
    } finally {
      vi.useRealTimers()
    }
    expect(f.attaches()).toEqual([3, 4, 3, 4])
    expect(inputs()).toEqual([])
  })

  it('a paste too big to hold while the tab attaches is cut with a word, and an Enter after it is not sent alone', async () => {
    const slow = deferred()
    const { f } = view(tab({ terminal: 3 }), true, 7, (fc) =>
      fc.answerWith((m) => (m === 'terminal.attach' ? slow.promise.then(() => answerOf(m)) : answerOf(m))),
    )
    await act(async () => {})
    keys.send('echo ')
    await act(async () => keys.send('y'.repeat(1_048_576)))
    await act(async () => keys.send('\r'))
    // The Enter after it is dropped too, and the word stays.
    expect(screen.getByText('Paste cut short: too much was typed before the tab was ready')).toBeTruthy()
    slow.resolve()
    await act(async () => {})
    await act(async () => {})
    const sent = f.calls.filter((c) => c.method === 'terminal.input').map((c) => (c.params as { data: string }).data)
    expect(sent).toEqual(['echo '])
  })

  it('input left unanswered when the connection drops does not hold up typing on the next connection', async () => {
    const never = new Promise<never>(() => {})
    const { f, session } = view(tab({ terminal: 3 }), true, 7, (fc) => fc.answerWith((m) => (m === 'terminal.input' ? never : answerOf(m))))
    await act(async () => {})
    keys.send('lost')
    await act(async () => session.connect(null))
    const next = fakeClient(8)
    await act(async () => session.connect(next.client))
    await act(async () => {})
    await act(async () => keys.send('ls'))
    expect(next.calls.filter((c) => c.method === 'terminal.input').map((c) => c.params)).toEqual([{ terminal: 3, data: 'ls' }])
    expect(f.calls.filter((c) => c.method === 'terminal.input')).toHaveLength(1)
  })

  it("input to a program that has ended is not called cut short: the tab's own notice stays", async () => {
    const { f } = view(tab({ terminal: 3, state: { kind: 'exited', code: 3, closed: false } }), true, 7, (fc) =>
      fc.answerWith((m) => (m === 'terminal.input' ? Promise.reject(new ProtocolError('failed', 'the program has exited')) : answerOf(m))),
    )
    await act(async () => {})
    await act(async () => keys.send('x'))
    await act(async () => {})
    expect(f.calls.some((c) => c.method === 'terminal.input')).toBe(true)
    expect(screen.queryByText(/cut short/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Run again' })).toBeTruthy()
  })

  it('one key is one character or the escape sequence a key sends; anything more arrived as a paste', () => {
    for (const key of ['a', 'é', 'ж', '🙂', '\r', '\x1b', '\x1b[A', '\x1bOP', '\x1b[15~', '\x1b[1;5C', '\x1bb']) expect(oneKey(key), JSON.stringify(key)).toBe(true)
    for (const paste of ['ab', 'éé', 'ls\r', '\x1b[200~x\x1b[201~', '\x1b[A\x1b[A']) expect(oneKey(paste), JSON.stringify(paste)).toBe(false)
  })

  for (const [what, typed, word] of [
    ['one key of two bytes', ['é'], 'Typing cut short'],
    ['keys typed one at a time', ['l', 's', '\r'], 'Typing cut short'],
    ['a paste of two characters', ['ab'], 'Paste cut short'],
  ] as const)
    it(`${what}, refused by a program that will not read, is called '${word}'`, async () => {
      const { f } = view(tab({ terminal: 3 }), true, 7, (fc) =>
        fc.answerWith((m) => (m === 'terminal.input' ? Promise.reject(new ProtocolError('inputFull', 'the program is not reading its input')) : answerOf(m))),
      )
      await act(async () => {})
      vi.useFakeTimers()
      try {
        for (const k of typed) keys.send(k)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(PATIENCE_MS + 500)
        })
      } finally {
        vi.useRealTimers()
      }
      expect(f.calls.some((c) => c.method === 'terminal.input')).toBe(true)
      expect(screen.getByText(`${word}: the program is not reading its input`)).toBeTruthy()
    })

  it('inputPieces never splits a character', () => {
    expect(inputPieces('ab', 1)).toEqual(['a', 'b'])
    expect(inputPieces('aжb', 2)).toEqual(['a', 'ж', 'b'])
    expect(inputPieces('🙂🙂', 5)).toEqual(['🙂', '🙂'])
    expect(inputPieces('short')).toEqual(['short'])
  })

  it('a terminal asked to take the focus gets it once it is shown', async () => {
    const before = keys.focus
    focusTerminal(4)
    const { rerender } = view(tab({ terminal: 3 }))
    await act(async () => {})
    await frame()
    expect(keys.focus).toBe(before)
    rerender(tab({ terminal: 4, title: 'zsh' }))
    await act(async () => {})
    await frame()
    expect(keys.focus).toBe(before + 1)
  })

  it('a view that takes the focus a frame later leaves it on a splitter the person went to meanwhile, until their next act', async () => {
    const [button, splitter] = [document.createElement('button'), document.createElement('div')]
    splitter.setAttribute('role', 'separator')
    splitter.tabIndex = 0
    document.body.append(button, splitter)
    let draw!: () => void
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => (draw = cb))
    view(tab({ terminal: 3 }))
    await act(async () => {})
    const before = keys.focus
    // A click on the tab, then a splitter before the next frame.
    button.focus()
    focusTerminal(3)
    splitter.focus()
    draw()
    expect([keys.focus, document.activeElement]).toEqual([before, splitter])
    // Now the act is made from the splitter: by the tab's key, say.
    focusTerminal(3)
    draw()
    expect(keys.focus).toBe(before + 1)
    button.remove()
    splitter.remove()
  })

  it('once a dialog closed, the terminal with the keys has the focus at once; a field that has it keeps it', async () => {
    focusTerminal(3)
    view(tab({ terminal: 3 }))
    await act(async () => {})
    await frame()
    const before = keys.focus
    focusNow()
    expect(keys.focus).toBe(before + 1)
    const field = document.body.appendChild(document.createElement('input'))
    field.focus()
    focusNow()
    field.remove()
    expect(keys.focus).toBe(before + 1)
    // Nobody has the keys, or a terminal that is not shown.
    keysAt.off()
    focusNow()
    focusTerminal(9)
    focusNow()
    expect(keys.focus).toBe(before + 1)
  })
})
