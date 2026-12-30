import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { FileInfo, Layout, Overlay } from '@agentloft/sdk/protocol.gen.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Win } from '../context.ts'
import { dockedNow, endedOf, hideOverlays, noteExits, openEntryByKey, raiseFile, showTopFile, testState } from './Overlays.tsx'

const running = (terminal: number) => ({ terminal, state: { kind: 'running' } }) as unknown as TabInfo
const exited = (terminal: number, closed: boolean) => ({ terminal, state: { kind: 'exited', code: 0, closed } }) as unknown as TabInfo
const withOverlay = (terminal: number, t: TabInfo) => ({
  layouts: { p: { rev: 1, layout: { overlays: [{ terminal }] } as unknown as Layout } },
  tabs: { p: [t] },
})
const map = (...ts: TabInfo[]) => new Map(ts.map((t) => [t.terminal, t]))

describe('how an overlay ended', () => {
  it('seen in the tabs drawn before: by itself', () => {
    expect(endedOf(7, map(exited(7, false)), map())).toBe('itself')
  })

  it('its end and its removal drawn at once: by itself still, from the change that told it', () => {
    // The tabs drawn before had it running; by the next drawing it is gone. The end came in a change between.
    noteExits(withOverlay(8, exited(8, false)))
    expect(endedOf(8, map(running(8)), map())).toBe('itself')
  })

  it('closed for it, elsewhere: told as such', () => {
    noteExits(withOverlay(9, exited(9, true)))
    expect(endedOf(9, map(running(9)), map())).toBe('elsewhere')
  })

  it('nothing told: unknown', () => {
    expect(endedOf(10, map(running(10)), map())).toBeNull()
  })
})

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('a docked entry opened by its key', () => {
  const empty = { main: [], left: [], right: [], bottom: [], overlays: [] }
  const placed = (layout: Partial<Layout>) => ({ layouts: { p: { rev: 1, layout: { ...empty, ...layout } as unknown as Layout } } })
  const win = () => {
    const w = {
      guest: false,
      project: { id: 'p' },
      layout: empty,
      actions: { showDocked: vi.fn(), openEntry: vi.fn() },
      view: { show: vi.fn() },
      notice: vi.fn(),
    }
    return { w, win: w as unknown as Win }
  }
  const menu = [{ id: 'logs', place: 'bottom' }]
  afterEach(() => {
    testState.docking.clear()
    testState.call = null
    testState.model = () => null
  })

  it('refused: the panel stays as it was, and the refusal is told', async () => {
    const { w, win: ww } = win()
    testState.call = (() => Promise.reject(new Error('failed: no such entry'))) as unknown as typeof testState.call
    openEntryByKey(ww, 'logs', menu)
    await flush()
    expect(w.actions.showDocked).not.toHaveBeenCalled()
    expect(w.notice).toHaveBeenCalled()
  })

  it('answered before the layout places it: shown, with its panel, only once placed', async () => {
    const { w, win: ww } = win()
    testState.call = (() => Promise.resolve({ terminal: 9, existing: false })) as unknown as typeof testState.call
    testState.model = () => placed({})
    openEntryByKey(ww, 'logs', menu)
    await flush()
    expect(w.actions.showDocked).not.toHaveBeenCalled()
    expect(w.view.show).not.toHaveBeenCalled()
    dockedNow(placed({ bottom: [{ terminal: 9 }] }))
    expect(w.actions.showDocked).toHaveBeenCalledWith('t9')
    expect(w.view.show).toHaveBeenCalledWith(9)
  })

  it('placed before the answer (or already running there): shown at the answer', async () => {
    const { w, win: ww } = win()
    testState.call = (() => Promise.resolve({ terminal: 9, existing: true })) as unknown as typeof testState.call
    testState.model = () => placed({ bottom: [{ terminal: 9 }] })
    openEntryByKey(ww, 'logs', menu)
    await flush()
    expect(w.actions.showDocked).toHaveBeenCalledWith('t9')
    expect(w.view.show).toHaveBeenCalledWith(9)
  })
})

describe('a file opened from the shell the person types in', () => {
  const file = { id: 5, generation: 2 } as FileInfo
  const by = { kind: 'shell' } as const
  afterEach(() => {
    testState.stack = { shown: false, top: null, keys: false }
    testState.mine.clear()
    testState.call = null
  })

  it('the top one that is out of sight comes up again when it is opened, and no other', () => {
    testState.stack = { shown: false, top: 2 ** 34 + 5, keys: false }
    showTopFile(6)
    expect(testState.stack.shown).toBe(false)
    showTopFile(5)
    expect(testState.stack).toEqual({ shown: true, top: 2 ** 34 + 5, keys: true })
    // Brought up from under another one by the daemon: in sight, and without the keys yet.
    testState.stack = { shown: true, top: 2 ** 34 + 5, keys: false }
    showTopFile(5)
    expect(testState.stack.keys).toBe(true)
  })

  it('an overlay itself comes over the stack, as the person’s; else the stack goes out of its way', () => {
    const asked: unknown[] = []
    testState.call = (async (method: string, params: unknown) => void asked.push([method, params])) as never
    testState.stack = { shown: true, top: 7, keys: true }
    const overlays: Overlay[] = [{ file: 5, opener: by }, { terminal: 7, opener: by }]
    expect(raiseFile(file, overlays)).toBe(true)
    expect(asked).toEqual([['files.place', { file: 5, generation: 2, place: 'overlay' }]])
    expect([...testState.mine]).toEqual([2 ** 34 + 5])
    expect(testState.stack.shown).toBe(true)
    expect(raiseFile(file, [{ terminal: 7, opener: by }])).toBe(false)
    expect(testState.stack).toEqual({ shown: false, top: 7, keys: false })
    testState.stack = { shown: true, top: 7, keys: true }
    hideOverlays()
    expect(testState.stack).toEqual({ shown: false, top: 7, keys: false })
  })
})
