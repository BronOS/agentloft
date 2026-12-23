import type { Layout, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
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
function panel(over: Partial<ViewInfo> = {}) {
  const closed: unknown[] = []
  const win = {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: LAYOUT,
    tabs: new Map([[1, shell]]),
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
    { tabs: [shell], views: [{ ...pad, ...over }], live: false },
  )
  return { closed }
}

/** Whether an element is hidden from assistive technology, by itself or an ancestor. */
const hidden = (el: Element | null): boolean => (el ? el.getAttribute('aria-hidden') === 'true' || hidden(el.parentElement) : false)

describe('a side panel’s tab strip', () => {
  it('holds only tabs for assistive technology; each ✕ is for the pointer, and Delete on a tab closes it', { timeout: 2000 }, () => {
    const { closed } = panel()
    const list = screen.getByRole('tablist', { name: /right/i })
    const controls = [...list.querySelectorAll('button, [role], [tabindex]')].filter((el) => !hidden(el) && el.getAttribute('role') !== 'presentation')
    expect(controls.map((el) => el.getAttribute('role'))).toEqual(['tab', 'tab'])
    // The ✕ stays, out of the tab order, named for the pointer's tooltip.
    for (const x of list.querySelectorAll<HTMLButtonElement>('button.x')) expect([x.tabIndex, hidden(x)]).toEqual([-1, true])
    const [view, term] = within(list).getAllByRole('tab')
    fireEvent.keyDown(view!, { key: 'Delete' })
    fireEvent.keyDown(term!, { key: 'Delete' })
    expect(closed).toEqual([
      ['view', 7],
      ['tabs', [1]],
    ])
  })

  it('a view’s tab says when its backend is restarting or stopped, as a terminal’s says its state', { timeout: 2000 }, () => {
    panel({ backend: 'restarting' })
    expect(screen.getByRole('tab', { name: /Notes/ }).querySelector('[aria-label="Its backend is restarting"]')).not.toBeNull()
    cleanup()
    panel({ backend: 'stopped' })
    expect(screen.getByRole('tab', { name: /Notes/ }).querySelector('[aria-label="Its backend stopped"]')).not.toBeNull()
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
    // happy-dom has no popovers: opening one says so with the toggle event the menu listens for.
    const was = HTMLElement.prototype.togglePopover
    HTMLElement.prototype.togglePopover = function (this: HTMLElement) {
      this.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' }))
      return true
    }
    try {
      fireEvent.click(screen.getByRole('button', { name: /Open here/ }))
    } finally {
      HTMLElement.prototype.togglePopover = was
    }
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
