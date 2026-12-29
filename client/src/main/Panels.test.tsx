import type { Layout, RoomInfo, TabInfo, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import { HereContext, WinContext, type Win } from '../context.ts'
import { Panels } from './Panels.tsx'
import { createPanelStore, type PanelStore } from './panelStore.ts'
import { listsOf } from './shown.ts'

// A terminal needs xterm.js and a live connection; these tests look only at what sits around it.
vi.mock('../terminal/TerminalView.tsx', async (actual) => ({ ...(await actual<object>()), TerminalView: () => <div className="cb" /> }))

afterEach(cleanup)

const pad: ViewInfo = { placement: 7, project: 'p1', plugin: 'dev.x.pad', pluginName: 'Pad', view: 'pad', place: 'zone', title: 'Notes', backend: 'up', dirty: false, hosts: ['zone'] }
const shell = tab(1, 'shell')
const EMPTY: Layout = { main: [], left: [], right: [], bottom: [], overlays: [], slots: [] }

/** The window's panels over `layout`, with a store of their own; what the window was asked to close. */
function panels(o: { layout: Partial<Layout>; tabs?: TabInfo[]; views?: ViewInfo[]; rooms?: RoomInfo[]; actions?: object; app?: Parameters<typeof renderInApp>[1]; before?: (s: PanelStore) => void; size?: { width: number; height: number; head: number } }) {
  const closed: unknown[] = []
  const layout = { ...EMPTY, ...o.layout }
  const tabs = new Map((o.tabs ?? []).map((t) => [t.terminal, t]))
  const store = createPanelStore({ project: 'p1', focused: null, store: null, ...(o.size ? { size: o.size, least: { on: true, width: 720, height: 300 } } : {}) })
  const lists = listsOf(layout, tabs)
  store.settle(lists, 1)
  o.before?.(store)
  const Window = () => {
    const state = useSyncExternalStore(store.subscribe, () => store.state)
    const win = {
      project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
      layout,
      tabs,
      rooms: new Map((o.rooms ?? []).map((r) => [r.id, r])),
      pages: new Map(),
      views: new Map((o.views ?? []).map((v) => [v.placement, v])),
      view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
      guest: false,
      panels: state,
      panelStore: store,
      actions: { closeView: (p: number) => void closed.push(['view', p]), close: (t: number[]) => void closed.push(['tabs', t]), panel: () => {}, ...o.actions },
      ask: () => {},
      notice: () => {},
    } as unknown as Win
    return (
      <WinContext.Provider value={win}>
        <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
          <Panels />
        </HereContext.Provider>
      </WinContext.Provider>
    )
  }
  const app = renderInApp(<Window />, { tabs: o.tabs ?? [], views: o.views ?? [], live: false, ...o.app })
  return { closed, store, app }
}

const strip = (side: string) => within(screen.getByRole('toolbar', { name: `In the ${side} panel` }))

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

describe('a panel’s strip', () => {
  const two = { layout: { right: [{ placement: 7 }, { terminal: 1 }] }, tabs: [shell], views: [pad] }

  it('has a button for each thing, pressed while it is on show; a click shows it beside the other, or hides it', { timeout: 2000 }, () => {
    panels(two)
    const pressed = () =>
      strip('right')
        .getAllByRole('button')
        .map((b) => [b.getAttribute('aria-label'), b.getAttribute('aria-pressed')])
    expect(pressed()).toEqual([
      ['Notes', 'true'],
      ['shell', 'false'],
    ])
    fireEvent.click(strip('right').getByRole('button', { name: 'shell' }))
    expect(screen.getAllByRole('group').flatMap((g) => g.dataset.key ?? [])).toEqual(['v7', 't1'])
    fireEvent.click(strip('right').getByRole('button', { name: 'Notes' }))
    fireEvent.click(strip('right').getByRole('button', { name: 'shell' }))
    expect(pressed().map((p) => p[1])).toEqual(['false', 'false'])
    expect(screen.queryByRole('complementary')).toBeNull()
  })

  it('Delete, a middle click and the bottom’s ✕ close the thing', { timeout: 2000 }, () => {
    const { closed } = panels({ ...two, layout: { right: [{ placement: 7 }], bottom: [{ terminal: 1 }] } })
    fireEvent.keyDown(strip('right').getByRole('button', { name: 'Notes' }), { key: 'Delete' })
    fireEvent(strip('right').getByRole('button', { name: 'Notes' }), new MouseEvent('auxclick', { button: 1, bubbles: true }))
    fireEvent.click(strip('bottom').getByRole('button', { name: 'shell' }).querySelector('.cx')!)
    expect(closed).toEqual([
      ['view', 7],
      ['view', 7],
      ['tabs', [1]],
    ])
  })

  it('says what a hidden thing wants: a view’s badge and backend, an agent that needs the person, a room’s unread messages, what is new', { timeout: 2000 }, () => {
    const agent = tab(1, 'webhooks', { kind: 'agent', agent: { agent: 'claude', label: 'Claude Code', mark: 'C', status: 'needsYou', isolated: false, adapter: 'agentloft.claude', queued: 0, freshOffer: false } })
    const member = { name: 'lead', terminal: 5, auto: true, unread: 2 }
    const room = { id: 9, project: 'p1', title: 'Retries', members: [member, { ...member, name: 'helper', unread: 1 }], ended: false, paused: null } as unknown as RoomInfo
    panels({
      layout: { right: [{ placement: 7 }, { terminal: 1 }, { room: 9 }, { placement: 8 }] },
      tabs: [agent],
      views: [
        { ...pad, badge: '4', backend: 'stopped' },
        { ...pad, placement: 8, title: 'Quiet' },
      ],
      rooms: [room],
      before: (s) => {
        s.panel('right', false)
        s.quiet('v8', { open: false, typing: () => false })
      },
    })
    expect(
      strip('right')
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Notes, its backend stopped, 4 new', 'webhooks, needs you', 'Retries, 3 unread', 'Quiet, new'])
    // The quiet badge has the pressed button's own colour, and would not be seen on it.
    expect([...document.querySelectorAll('.pstrip .al-badge')].map((b) => [b.textContent, b.className])).toEqual(['4', '3', 'new'].map((n) => [n, 'al-badge']))
    expect(strip('right').getByRole('button', { name: /webhooks/ }).querySelector('[data-st="needs-you"]')).not.toBeNull()
  })

  it('is not there while the panel holds nothing', { timeout: 2000 }, () => {
    panels({ layout: { right: [{ terminal: 1 }] }, tabs: [shell] })
    expect(screen.getAllByRole('toolbar').map((t) => t.getAttribute('aria-label'))).toEqual(['In the right panel'])
  })
})

describe('a thing’s header', () => {
  it('a terminal alone at the bottom has none; beside another each has its name', { timeout: 2000 }, () => {
    const { store } = panels({ layout: { bottom: [{ terminal: 1 }, { terminal: 2 }] }, tabs: [shell, tab(2, 'logs')] })
    expect(screen.queryByRole('heading')).toBeNull()
    act(() => store.show('t2', true))
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual(['shell', 'logs'])
  })

  it('stays over a lone terminal with buttons its opener put there: they are pressed nowhere else', { timeout: 2000 }, () => {
    const press = vi.fn()
    const framed = tab(1, 'review', { frame: { by: { kind: 'shell' }, buttons: [{ id: 'ok', label: 'Approve' }] } } as Partial<TabInfo>)
    panels({ layout: { bottom: [{ terminal: 1 }] }, tabs: [framed], actions: { press } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(press).toHaveBeenCalledWith(1, 'ok')
  })
})

describe('an empty panel’s Open here… menu', () => {
  it('an agent entry shows its agent’s mark, as in the + menu', { timeout: 2000 }, async () => {
    const agents = [{ id: 'claude', plugin: 'agentloft.claude', label: 'Claude Code', mark: 'C', state: 'ready', refuses: [], isolated: false, replies: true, models: [], efforts: [] }]
    panels({
      layout: {},
      before: (s) => s.panel('right', true),
      app: {
        live: true,
        settings: {
          newTabMenu: [
            { id: 'shell', label: 'Shell', launch: { kind: 'shell' }, scope: 'all', place: 'tab' },
            { id: 'cc', label: 'claude', launch: { kind: 'agent', agent: 'claude' }, scope: 'all', place: 'tab' },
          ],
        } as never,
        answer: (m) => (m === 'agents.list' ? { agents } : undefined),
      },
    })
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
    const { app } = panels({ layout: { right: [{ terminal: 1 }] }, tabs: [agent], app: { live: true } })
    expect(screen.getByText('Claude Code’s plugin stopped')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Restart plugin' }))
    expect(app.calls.at(-1)).toEqual({ method: 'plugin.restart', params: { plugin: 'agentloft.claude' } })
  })
})

const icon = () => strip('right').getByRole('button', { name: 'shell' })
const bottom = () => screen.getByRole('region', { name: 'Bottom panel' })

describe('with no room beside the centre', () => {
  const both = { layout: { left: [{ placement: 7 }], right: [{ terminal: 1 }], bottom: [{ terminal: 2 }] }, tabs: [shell, tab(2, 'dev')], views: [pad] }
  const small = { width: 1000, height: 480, head: 76 }

  it('a panel is away but for its strip; its icon opens it over the centre, not pressed until then, and puts it away', { timeout: 2000 }, () => {
    panels({ ...both, size: small })
    expect(icon().getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryByRole('complementary', { name: 'Right panel' })).toBeNull()
    fireEvent.click(icon())
    expect(icon().getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('complementary', { name: 'Right panel' }).classList.contains('over')).toBe(true)
    fireEvent.click(icon())
    expect(screen.queryByRole('complementary', { name: 'Right panel' })).toBeNull()
  })

  it('the first header has the pin, over the centre or pinned; the bottom has a header then', { timeout: 2000 }, () => {
    const { store } = panels({ ...both, size: small })
    expect(screen.queryByRole('button', { name: /^Keep this panel/ })).toBeNull()
    fireEvent.click(strip('bottom').getByRole('button', { name: 'dev' }))
    const pin = () => within(bottom()).getByRole('button', { name: 'Keep this panel beside the agent' })
    expect(within(bottom()).getByRole('heading', { name: 'dev' })).toBeTruthy()
    expect(pin().getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(pin())
    expect([pin().getAttribute('aria-pressed'), bottom().classList.contains('over'), store.state.where.bottom]).toEqual(['true', false, 'beside'])
    fireEvent.click(pin())
    expect([pin().getAttribute('aria-pressed'), store.state.where.bottom]).toEqual(['false', 'over'])
  })

  it('Esc puts it away while the focus is in it, not in a terminal of it or outside', { timeout: 2000 }, () => {
    const { store } = panels({ ...both, size: { ...small, width: 800 }, before: (s) => s.panel('left') })
    const panel = screen.getByRole('complementary', { name: 'Left panel' })
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(store.state.where.left).toBe('over')
    expect(document.activeElement).toBe(panel)
    fireEvent.keyDown(within(panel).getByRole('button', { name: 'Notes: more' }), { key: 'Escape' })
    expect(store.state.where.left).toBe('away')
  })

  it('on a phone the strips are one row of icons, one thing covers the centre, and nothing is pinned or resized', { timeout: 2000 }, () => {
    const { store } = panels({ ...both, size: { ...small, width: 390 } })
    const row = document.querySelector('.strips')!
    expect([...row.children].map((s) => s.getAttribute('aria-label'))).toEqual(['In the left panel', 'In the bottom panel', 'In the right panel'])
    expect([row.querySelector('.nm'), row.querySelector('.cx')]).toEqual([null, null])
    const on = [...store.state.sides.bottom.on]
    fireEvent.click(strip('bottom').getByRole('button', { name: 'dev' }))
    fireEvent.click(strip('right').getByRole('button', { name: 'shell' }))
    expect(screen.getAllByRole('group').flatMap((g) => g.dataset.key ?? [])).toEqual(['t1'])
    expect([screen.queryByRole('separator'), screen.queryByRole('button', { name: /^Keep this panel/ })]).toEqual([null, null])
    expect(store.state.sides.bottom.on).toEqual(on)
  })
})
