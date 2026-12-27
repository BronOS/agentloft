import type { Layout, TabInfo, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { HereContext, WinContext, type Win } from '../context.ts'
import { setWhere } from '../keys.ts'
import { focus } from '../terminal/focus.ts'
import type { Actions } from './actions.ts'
import { Overlays, showFromMark } from './Overlays.tsx'
import { NO_PANEL_STATE } from './panelStore.ts'

// A terminal needs xterm.js and a live connection; these tests look only at what sits around it.
vi.mock('../terminal/TerminalView.tsx', async (actual) => ({ ...(await actual<object>()), TerminalView: () => <div className="cb" /> }))

afterEach(cleanup)
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  }
})

const pad: ViewInfo = { placement: 7, project: 'p1', plugin: 'dev.x.pad', pluginName: 'Pad', view: 'pad', place: 'overlay', title: 'Pad', backend: 'up', dirty: false, hosts: ['overlay'] }
const LAYOUT: Layout = { main: [], left: [], right: [], bottom: [], overlays: [{ placement: 7, opener: { kind: 'shell' } }], slots: [] }

/** The overlays with Pad on top, shown; what the window was asked to close. */
async function padOnTop(): Promise<{ dialog: HTMLDialogElement; closed: number[] }> {
  const closed: number[] = []
  const win = {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: LAYOUT,
    tabs: new Map(),
    rooms: new Map(),
    files: new Map(),
    news: new Set(),
    views: new Map([[7, pad]]),
    view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
    guest: false,
    panels: NO_PANEL_STATE,
    panelStore: null,
    actions: { closeView: (p: number) => void closed.push(p) } as unknown as Actions,
    ask: () => {},
    notice: () => {},
  } as unknown as Win
  renderInApp(
    <WinContext.Provider value={win}>
      <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
        <Overlays />
      </HereContext.Provider>
    </WinContext.Provider>,
    { views: [pad] },
  )
  await act(async () => showFromMark())
  return { dialog: document.querySelector<HTMLDialogElement>('dialog.ovl')!, closed }
}

describe('a plugin view on top of the overlays', () => {
  it('an Esc its page does not use closes the view, as the person closing it', async () => {
    const { dialog, closed } = await padOnTop()
    expect(dialog.hasAttribute('open')).toBe(true)
    // No page to hear it here: unused, so the view closes (the stack does not merely hide).
    await act(async () => void fireEvent.keyDown(dialog, { key: 'Escape' }))
    expect(closed).toEqual([7])
  })

  it('Esc over it is taken at its keydown, never by stopping the dialog’s cancel: the close is the client’s', async () => {
    const { dialog, closed } = await padOnTop()
    let cancelled = 0
    dialog.addEventListener('cancel', () => void cancelled++)
    // The keydown's default (the browser's close request) is prevented, so no cancel comes: a cancel prevented without
    // the person's activation works only once, and the next Esc would close the dialog under the page.
    let notPrevented = true
    await act(async () => void (notPrevented = fireEvent.keyDown(dialog, { key: 'Escape' })))
    expect(notPrevented).toBe(false)
    expect(cancelled).toBe(0)
    expect(closed).toEqual([7])
  })

  it('its header names no overlay key: that is the terminals’ hint, not a plugin page’s', async () => {
    // The quick terminal's key, which hides the stack.
    setWhere({ preset: 'ctrl', entries: [{ entry: 'quick', shortcut: { code: 'Backquote', ctrl: true, alt: false, shift: false, meta: false } }] })
    const { dialog } = await padOnTop()
    expect(dialog.textContent).toContain('Pad')
    expect(dialog.textContent).not.toMatch(/hides/)
    setWhere({ entries: [] })
  })
})

const agent = {
  terminal: 4,
  project: 'p1',
  title: 'webhooks',
  kind: 'agent',
  argv: null,
  run: 1,
  state: { kind: 'running' },
  agent: { agent: 'claude', label: 'Claude Code', mark: 'C', status: 'busy', isolated: false, adapter: 'agentloft.claude', queued: 1, freshOffer: false },
} satisfies TabInfo

/** The overlays with the agent on top, shown. `tab`: what the window takes for the tab on show. */
async function agentOnTop(tab: TabInfo | null) {
  const win = {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: { ...LAYOUT, overlays: [{ terminal: 4, opener: { kind: 'shell' } }] },
    tabs: new Map([[4, agent]]),
    rooms: new Map(),
    files: new Map(),
    news: new Set(),
    views: new Map(),
    view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
    guest: false,
    panels: NO_PANEL_STATE,
    panelStore: null,
    actions: { close: () => {} } as unknown as Actions,
    ask: () => {},
    notice: () => {},
  } as unknown as Win
  const r = renderInApp(
    <WinContext.Provider value={win}>
      <HereContext.Provider value={{ tab, fresh: null, pick: () => {} }}>
        <Overlays />
      </HereContext.Provider>
    </WinContext.Provider>,
    {
      tabs: [agent],
      live: true,
      answer: (m) => (m === 'agents.queue' ? { queued: [{ send: 's1', from: { kind: 'plugin', plugin: 'mail', name: 'Mail' }, preview: 'Deploy moved' }] } : undefined),
    },
  )
  await act(async () => showFromMark())
  return r
}

describe('an agent on top of the overlays', () => {
  it('gets its notices, as in the centre: texts waiting are listed with Don’t send it', async () => {
    const r = await agentOnTop(null)
    expect(document.body.textContent).toContain('From Mail: “Deploy moved”')
    fireEvent.click([...document.querySelectorAll<HTMLButtonElement>('dialog.ovl button')].find((b) => b.textContent === 'Don’t send it')!)
    expect(r.calls.at(-1)).toEqual({ method: 'agents.clear', params: { terminal: 4 } })
  })

  it('has the keys in a project with nothing in its tab row, where it is also what the address falls back to', async () => {
    await agentOnTop(agent)
    expect(document.querySelector('dialog.ovl')!.hasAttribute('open')).toBe(true)
    expect(focus.terminal).toBe(4)
  })
})
