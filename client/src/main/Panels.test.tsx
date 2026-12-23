import type { Layout, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import { HereContext, WinContext, type Win } from '../context.ts'
import { Panels } from './Panels.tsx'

// A terminal needs xterm.js and a live connection; these tests look only at what sits around it.
vi.mock('../terminal/TerminalView.tsx', async (actual) => ({ ...(await actual<object>()), TerminalView: () => <div className="cb" /> }))

afterEach(cleanup)

const pad: ViewInfo = { placement: 7, project: 'p1', plugin: 'dev.x.pad', pluginName: 'Pad', view: 'pad', place: 'zone', title: 'Notes', backend: 'up', dirty: false, hosts: ['zone'] }
const shell = tab(1, 'shell')
const LAYOUT: Layout = { main: [], left: [], right: [{ placement: 7 }, { terminal: 1 }], bottom: [], overlays: [], slots: [] }

/** The right panel holding a view and a shell; what the window was asked to close. */
function panel(over: Partial<ViewInfo> = {}, docked = shell) {
  const closed: unknown[] = []
  const win = {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: LAYOUT,
    tabs: new Map([[1, docked]]),
    rooms: new Map(),
    views: new Map([[7, { ...pad, ...over }]]),
    view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
    guest: false,
    panels: { left: false, bottom: false, right: true },
    actions: { closeView: (p: number) => void closed.push(['view', p]), close: (t: number[]) => void closed.push(['tabs', t]), panel: () => {} },
    ask: () => {},
    notice: () => {},
  } as unknown as Win
  renderInApp(
    <WinContext.Provider value={win}>
      <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
        <Panels />
      </HereContext.Provider>
    </WinContext.Provider>,
    { tabs: [docked], views: [{ ...pad, ...over }], live: false },
  )
  return { closed }
}

/** Clicks what opens a menu. happy-dom has no popovers: opening one says so with the toggle event the menu listens for. */
function opens(button: HTMLElement) {
  const was = HTMLElement.prototype.togglePopover
  HTMLElement.prototype.togglePopover = function (this: HTMLElement) {
    this.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' }))
    return true
  }
  try {
    fireEvent.click(button)
  } finally {
    HTMLElement.prototype.togglePopover = was
  }
}

describe('a side panel’s name', () => {
  it('names the one on show, and lists all with a ✕ each; Delete closes the one it is pressed on', { timeout: 2000 }, () => {
    HTMLElement.prototype.hidePopover ??= () => {}
    const { closed } = panel()
    const name = screen.getByRole('button', { name: /^Notes/ })
    expect(name.textContent).toBe('Notes1 of 2')
    fireEvent.keyDown(name, { key: 'Delete' })
    opens(name)
    const rows = screen.getAllByRole('menuitemradio', { hidden: true })
    expect(rows.map((r) => [r.textContent, r.getAttribute('aria-checked')])).toEqual([
      ['NotesPad', 'true'],
      ['$shellshell', 'false'],
    ])
    fireEvent.keyDown(rows[1]!, { key: 'Delete' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close Notes', hidden: true }))
    expect(closed).toEqual([
      ['view', 7],
      ['tabs', [1]],
      ['view', 7],
    ])
  })

  it('says when a view’s backend is restarting or stopped, as a terminal’s says its state', { timeout: 2000 }, () => {
    panel({ backend: 'restarting' })
    expect(screen.getByRole('button', { name: /Notes/ }).querySelector('[aria-label="Its backend is restarting"]')).not.toBeNull()
    cleanup()
    panel({ backend: 'stopped' })
    expect(screen.getByRole('button', { name: /Notes/ }).querySelector('[aria-label="Its backend stopped"]')).not.toBeNull()
  })

  it('marks that an agent out of sight there needs the person', { timeout: 2000 }, () => {
    const agent = tab(1, 'webhooks', { kind: 'agent', agent: { agent: 'claude', label: 'Claude Code', mark: 'C', status: 'needsYou', isolated: false, adapter: 'agentloft.claude', queued: 0, freshOffer: false } })
    panel({}, agent)
    expect(screen.getByRole('img', { name: 'webhooks needs you' })).toBeTruthy()
  })
})

describe('an empty panel’s Open here… menu', () => {
  it('an agent entry shows its agent’s mark, as in the + menu', { timeout: 2000 }, async () => {
    const win = {
      project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
      layout: { ...LAYOUT, right: [] },
      tabs: new Map(),
      rooms: new Map(),
      views: new Map(),
      view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
      guest: false,
      panels: { left: false, bottom: false, right: true },
      actions: { open: () => Promise.resolve(null), panel: () => {} },
      ask: () => {},
      notice: () => {},
    } as unknown as Win
    const agents = [{ id: 'claude', plugin: 'agentloft.claude', label: 'Claude Code', mark: 'C', state: 'ready', refuses: [], isolated: false, replies: true, models: [], efforts: [] }]
    renderInApp(
      <WinContext.Provider value={win}>
        <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
          <Panels />
        </HereContext.Provider>
      </WinContext.Provider>,
      {
        live: true,
        settings: {
          newTabMenu: [
            { id: 'shell', label: 'Shell', launch: { kind: 'shell' }, scope: 'all', place: 'tab' },
            { id: 'cc', label: 'claude', launch: { kind: 'agent', agent: 'claude' }, scope: 'all', place: 'tab' },
          ],
        } as never,
        answer: (m) => (m === 'agents.list' ? { agents } : undefined),
      },
    )
    await act(async () => {})
    opens(screen.getByRole('button', { name: /Open here/ }))
    const row = screen.getByRole('menuitem', { name: /claude/, hidden: true })
    expect(row.querySelector('.al-am')?.textContent).toBe('C')
  })
})

describe('an agent in a side panel', () => {
  it('gets its notices, as in the centre: a stopped plugin offers Restart plugin', { timeout: 2000 }, () => {
    const agent = tab(1, 'webhooks', {
      kind: 'agent',
      agent: { agent: 'claude', label: 'Claude Code', mark: 'C', status: 'unknown', isolated: false, adapter: 'agentloft.claude', queued: 0, freshOffer: false, why: 'adapterFailed' },
    })
    const win = {
      project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
      layout: { ...LAYOUT, right: [{ terminal: 1 }] },
      tabs: new Map([[1, agent]]),
      rooms: new Map(),
      views: new Map(),
      view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
      guest: false,
      panels: { left: false, bottom: false, right: true },
      actions: { close: () => {}, panel: () => {} },
      ask: () => {},
      notice: () => {},
    } as unknown as Win
    const r = renderInApp(
      <WinContext.Provider value={win}>
        <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
          <Panels />
        </HereContext.Provider>
      </WinContext.Provider>,
      { tabs: [agent], live: true },
    )
    expect(screen.getByText('Claude Code’s plugin stopped')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Restart plugin' }))
    expect(r.calls.at(-1)).toEqual({ method: 'plugin.restart', params: { plugin: 'agentloft.claude' } })
  })
})
