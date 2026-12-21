import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { Layout, TabInfo, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { HereContext, WinContext, type Win } from '../context.ts'
import { askDialog, DialogHost, endCloseQuestion } from './DialogHost.tsx'

afterEach(() => {
  act(() => endCloseQuestion(7, 3))
  cleanup()
})
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  }
})

const pad: ViewInfo = { placement: 7, project: 'p1', plugin: 'dev.x.pad', pluginName: 'Pad', view: 'pad', place: 'tab', title: 'Notes', backend: 'up', dirty: true, hosts: ['tab'] }
const LAYOUT: Layout = { main: [{ kind: 'view', placement: 7 }], left: [], right: [], bottom: [], overlays: [], slots: [] } as unknown as Layout

/** The window's dialog host, asked about closing Pad (question 3); what the daemon was told and what was noticed. */
function asked(answerClose: () => unknown = () => ({})) {
  const notices: string[] = []
  const win = {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: LAYOUT,
    tabs: new Map(),
    views: new Map([[7, pad]]),
    view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
    guest: false,
    actions: {},
    notice: (t: string) => void notices.push(t),
  } as unknown as Win
  const r = renderInApp(
    <WinContext.Provider value={win}>
      <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
        <DialogHost />
      </HereContext.Provider>
    </WinContext.Provider>,
    { views: [pad], answer: ((m: string) => (m === 'view.answerClose' ? answerClose() : {})) as never },
  )
  act(() => askDialog({ kind: 'closeView', placement: 7, ask: 3 }))
  return { ...r, notices }
}

const question = () => screen.queryByRole('dialog', { name: 'Close Notes?' })

describe('the question before closing an unsaved view', () => {
  it('ends when the view is saved meanwhile, or gone', { timeout: 2000 }, () => {
    const saved = asked()
    expect(question()).toBeTruthy()
    saved.update((m) => ({ ...m, views: { ...m.views, 7: { ...pad, dirty: false } } }))
    expect(question()).toBeNull()
    cleanup()
    const gone = asked()
    expect(question()).toBeTruthy()
    gone.update((m) => ({ ...m, views: {} }))
    expect(question()).toBeNull()
  })

  it('ends when the daemon says that question ended; another question’s end does not end it', { timeout: 2000 }, () => {
    asked()
    // Another view's question, and an earlier question about this view, answered meanwhile.
    act(() => endCloseQuestion(8, 3))
    act(() => endCloseQuestion(7, 2))
    expect(question()).toBeTruthy()
    act(() => endCloseQuestion(7, 3))
    expect(question()).toBeNull()
  })

  it('an answer that came too late says the view was kept', { timeout: 2000 }, async () => {
    const r = asked(() => Promise.reject(new ProtocolError('refused', 'no such question')))
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Close without saving' })))
    expect(r.calls.some((c) => c.method === 'view.answerClose')).toBe(true)
    expect(question()).toBeNull()
    expect(r.notices).toEqual(['That question had already ended, so Notes was kept. Close it again to be asked again.'])
  })
})

const sleeper: TabInfo = { terminal: 1, project: 'p1', title: 'sleeper', kind: 'command', argv: ['sleep', '300'], run: 1, state: { kind: 'running' } }
const shell: TabInfo = { terminal: 2, project: 'p1', title: 'zsh', kind: 'shell', argv: null, run: 1, state: { kind: 'running' } }

/** The window's dialog host, asked about closing `t`; what was closed, what the daemon was told and what was noticed. */
function asking(t: TabInfo, update: () => unknown = () => ({})) {
  const notices: string[] = []
  const closes: unknown[] = []
  const win = {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: LAYOUT,
    tabs: new Map([[t.terminal, t]]),
    views: new Map(),
    view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
    guest: false,
    actions: { close: (terminals: number[], o: unknown) => void closes.push([terminals, o]) },
    notice: (text: string) => void notices.push(text),
  } as unknown as Win
  const r = renderInApp(
    <WinContext.Provider value={win}>
      <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
        <DialogHost />
      </HereContext.Provider>
    </WinContext.Provider>,
    { answer: ((m: string) => (m === 'project.update' ? update() : {})) as never },
  )
  const ask = () => act(() => askDialog({ kind: 'close', terminals: [t.terminal] }))
  ask()
  return { ...r, notices, closes, ask }
}
const dialog = (name: string) => screen.getByRole('dialog', { name: `Close ${name}?` })
const never = () => screen.getByRole('checkbox', { name: 'Don’t ask again in this project' }) as HTMLInputElement

describe('the question before closing one tab', () => {
  it('names the tab, says what closing stops, and offers not to ask again here', { timeout: 2000 }, async () => {
    const r = asking(sleeper)
    const d = dialog('sleeper')
    expect(d.querySelector('li')?.textContent).toContain('sleeper')
    expect(d.textContent).toContain('▲ sleeper is still running; closing stops it.')
    expect(never().checked).toBe(false)
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Close tab' })))
    expect(r.closes).toEqual([[[1], { asked: true }]])
    expect(r.calls.some((c) => c.method === 'project.update')).toBe(false)
  })

  it('an idle tab asked about has no line about stopping it', { timeout: 2000 }, () => {
    asking(shell)
    expect(dialog('zsh').textContent).not.toContain('still running')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  })

  it('ticked, the tab closes and this project stops asking', { timeout: 2000 }, async () => {
    const r = asking(sleeper)
    fireEvent.click(never())
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Close tab' })))
    expect(r.calls).toContainEqual({ method: 'project.update', params: { project: 'p1', askBeforeClose: 'never' } })
    expect(r.closes).toEqual([[[1], { asked: true }]])
  })

  it('ticked and cancelled, nothing changes, and the next question starts unticked', { timeout: 2000 }, async () => {
    const r = asking(sleeper)
    fireEvent.click(never())
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Cancel' })))
    expect(r.closes).toEqual([])
    expect(r.calls.some((c) => c.method === 'project.update')).toBe(false)
    r.ask()
    expect(never().checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  })

  it('closes the tab even when the project could not be changed, and says so', { timeout: 2000 }, async () => {
    const r = asking(sleeper, () => {
      throw new ProtocolError('unavailable', 'the store is busy')
    })
    fireEvent.click(never())
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Close tab' })))
    expect(r.closes).toEqual([[[1], { asked: true }]])
    expect(r.notices).toHaveLength(1)
    expect(r.notices[0]).toMatch(/^harbor still asks before closing a tab\./)
  })
})

describe('the question before closing a plugin view, under Always', () => {
  const saved: ViewInfo = { ...pad, dirty: false }
  function askingView() {
    const notices: string[] = []
    const closes: unknown[] = []
    const win = {
      project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
      layout: LAYOUT,
      tabs: new Map(),
      views: new Map([[7, saved]]),
      view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
      guest: false,
      actions: { closeView: (placement: number, o: unknown) => void closes.push([placement, o]) },
      notice: (text: string) => void notices.push(text),
    } as unknown as Win
    const r = renderInApp(
      <WinContext.Provider value={win}>
        <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
          <DialogHost />
        </HereContext.Provider>
      </WinContext.Provider>,
      { views: [saved] },
    )
    act(() => askDialog({ kind: 'closeViewAsk', placement: 7 }))
    return { ...r, notices, closes }
  }

  it('names the view and its plugin, closes it on yes, and can stop asking in this project', { timeout: 2000 }, async () => {
    const r = askingView()
    const d = screen.getByRole('dialog', { name: 'Close Notes?' })
    expect(d.querySelector('li')?.textContent).toContain('Notes')
    expect(d.querySelector('li')?.textContent).toContain('Pad')
    expect(d.textContent).not.toContain('still running')
    fireEvent.click(never())
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Close tab' })))
    expect(r.closes).toEqual([[7, { asked: true }]])
    expect(r.calls).toContainEqual({ method: 'project.update', params: { project: 'p1', askBeforeClose: 'never' } })
  })

  it('Cancel keeps it', { timeout: 2000 }, async () => {
    const r = askingView()
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Cancel' })))
    expect(r.closes).toEqual([])
  })
})
