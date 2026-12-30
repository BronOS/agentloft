import type { Bridge, OpenWindow } from '@agentloft/sdk/bridge.ts'
import type { FileInfo, TabInfo, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { Layout } from '@agentloft/sdk/protocol.gen.ts'
import { createView } from '@agentloft/sdk/view.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { useSyncExternalStore, type ReactNode } from 'react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import { HereContext, WinContext, type Win } from '../context.ts'
import type { Actions } from './actions.ts'
import { ProjectMenu } from './ProjectMenu.tsx'
import { TabRow } from './TabRow.tsx'
import { Bar } from './Bar.tsx'
import { Centre } from './Centre.tsx'
import { NO_PANEL_STATE } from './panelStore.ts'
import { PluginNotices } from '../plugins/notices.tsx'

afterEach(cleanup)
// happy-dom has no popovers: open and close them by an attribute, with the toggle event a menu listens for.
function setOpen(el: HTMLElement, open: boolean) {
  if (el.hasAttribute('data-open') === open) return
  el.toggleAttribute('data-open', open)
  el.dispatchEvent(Object.assign(new Event('toggle'), { newState: open ? 'open' : 'closed' }))
}
const needsThree = (t: TabInfo) => t.terminal === 3 || t.terminal === 1
beforeAll(() => {
  HTMLElement.prototype.showPopover = function (this: HTMLElement) {
    setOpen(this, true)
  }
  HTMLElement.prototype.hidePopover = function (this: HTMLElement) {
    setOpen(this, false)
  }
  HTMLElement.prototype.togglePopover = function (this: HTMLElement) {
    setOpen(this, !this.hasAttribute('data-open'))
    return this.hasAttribute('data-open')
  }
})

const project = { id: 'p1', name: 'harbor', color: 'blue' as const, open: true, folder: null }
const projects = [project, { id: 'p2', name: 'tidepool', color: 'green' as const, open: true, folder: null }]
const pane = (terminal: number) => ({ kind: 'pane' as const, terminal })
const group = (id: string, ...ts: number[]) => ({ kind: 'group' as const, id, members: ts.map(pane) })
const layoutOf = (...main: Layout['main']): Layout => ({ main, left: [], right: [], bottom: [], overlays: [], slots: [] })

/** A window over a layout that a test changes, with a real view; nothing it does reaches a daemon. */
function window(start: Layout, tabs: TabInfo[], o: { start?: number; guest?: boolean; phone?: boolean; views?: ViewInfo[]; files?: FileInfo[]; news?: string[]; actions?: Partial<Actions> } = {}) {
  let layout = start
  const listeners = new Set<() => void>()
  const view = createView({ layout: () => layout, onLayout: (cb) => (listeners.add(cb), () => listeners.delete(cb)), start: o.start ?? null, moved: () => {} })
  const win = (): Win => ({
    project,
    layout,
    tabs: new Map(tabs.map((t) => [t.terminal, t])),
    views: new Map((o.views ?? []).map((v) => [v.placement, v])),
    pages: new Map(), rooms: new Map(),
    files: new Map((o.files ?? []).map((f) => [f.id, f])),
    news: new Set(o.news),
    view,
    guest: o.guest ?? false,
    panels: { ...NO_PANEL_STATE, phone: o.phone ?? false },
    panelStore: null,
    actions: (o.actions ?? {}) as Actions,
    ask: () => {},
    notice: () => {},
    notices: new PluginNotices(),
  })
  let version = 0
  /** Draws the window again on each layout change, as the main window does. */
  function Host({ children }: { children: ReactNode }) {
    useSyncExternalStore(
      (cb) => (listeners.add(cb), () => listeners.delete(cb)),
      () => version,
    )
    return (
      <WinContext.Provider value={win()}>
        <HereContext.Provider value={{ tab: null, fresh: null, pick: (_p, t) => (typeof t === 'number' ? view.show(t) : 'view' in t ? view.showView(t.view) : 'page' in t ? view.showPage(t.page) : 'room' in t ? view.showRoom(t.room) : view.showFile(t.file)) }}>{children}</HereContext.Provider>
      </WinContext.Provider>
    )
  }
  return {
    view,
    wrap: (ui: ReactNode) => <Host>{ui}</Host>,
    /** The layout changes, as another window or the daemon would change it. */
    set(next: Layout) {
      layout = next
      version++
      act(() => listeners.forEach((cb) => cb()))
    },
    /** The window becomes as narrow as a phone's, or wide again. */
    phone(on: boolean) {
      o = { ...o, phone: on }
      version++
      act(() => listeners.forEach((cb) => cb()))
    },
  }
}

const tabs = [tab(1, 'lead'), tab(2, 'dev-1'), tab(3, 'dev-2'), tab(4, 'notes')]

describe('the tab row', () => {
  it('the next member takes the place', () => {
    const w = window(layoutOf(group('g', 1, 2, 3)), tabs, { start: 2 })
    renderInApp(w.wrap(<TabRow />), { projects, tabs })
    expect(screen.getByRole('tab', { name: /lead · dev-1/ })).toBeTruthy()
    // dev-1 closes: dev-2, the next member, is shown in its place.
    w.set(layoutOf(group('g', 1, 3)))
    expect(screen.getByRole('tab', { name: /lead · dev-2/ })).toBeTruthy()
    // notes joins as the last member and is shown; it closes: the previous one, dev-2, is shown.
    w.set(layoutOf(group('g', 1, 3, 4)))
    act(() => w.view.show(4))
    w.set(layoutOf(group('g', 1, 3)))
    expect(screen.getByRole('tab', { name: /lead · dev-2/ }).getAttribute('aria-selected')).toBe('true')
    expect(w.view.focused).toBe(3)
  })

  it('a hidden member that needs you is told', () => {
    const w = window(layoutOf(group('g', 1, 2, 3), pane(4)), tabs, { start: 1 })
    renderInApp(w.wrap(<TabRow needs={needsThree} />), { projects, tabs })
    const caret = screen.getByRole('button', { name: /tabs in the group/ })
    // The shown member needing you is in sight: only dev-2 is out of it.
    expect(caret.textContent).toContain('!')
    const told = screen.getByRole('tab', { name: /lead/ }).getAttribute('aria-description')
    expect(told).toContain('dev-2 needs you')
    expect(told).not.toContain('lead needs')
  })

  it('no ! when the only one that needs you is in sight', () => {
    const w = window(layoutOf(group('g', 1, 2, 3)), tabs, { start: 1 })
    renderInApp(w.wrap(<TabRow needs={(t) => t.terminal === 1} />), { projects, tabs })
    expect(screen.getByRole('button', { name: /tabs in the group/ }).textContent).not.toContain('!')
  })
})

/** The pointer at `x` along the row. */
const at = (x: number) => ({ pointerId: 1, button: 0, clientX: x, clientY: 15 })
/** The row of four, the first shown; every tab is 100 px wide. What was moved in front of what. */
function dragging() {
  const moves: unknown[] = []
  const w = window(layoutOf(pane(1), pane(2), pane(3), pane(4)), tabs, {
    start: 1,
    actions: { move: async (item, to) => (moves.push([item, to]), null) },
  })
  renderInApp(w.wrap(<TabRow />), { projects, tabs })
  const row = screen.getByRole('tablist')
  row.getBoundingClientRect = () => new DOMRect(0, 0, 400, 30)
  for (const [i, el] of [...row.querySelectorAll('.tw')].entries()) el.getBoundingClientRect = () => new DOMRect(i * 100, 0, 100, 30)
  const notes = screen.getByRole('tab', { name: 'notes' })
  notes.setPointerCapture = () => {}
  fireEvent.pointerDown(notes, at(350))
  return { notes, moves, view: w.view }
}

describe('a drag of a tab', () => {
  const FIRST = [[{ kind: 'terminal', terminal: 4 }, { kind: 'tab', before: { kind: 'terminal', terminal: 1 } }]]

  it('let go before the window has drawn it, it still moves the tab and does not pick it', () => {
    const { notes, moves, view } = dragging()
    act(() => {
      fireEvent.pointerMove(notes, at(200))
      fireEvent.pointerMove(notes, at(10))
      fireEvent.pointerUp(notes, at(10))
      fireEvent.click(notes, { detail: 1 })
    })
    expect(moves).toEqual(FIRST)
    expect(view.focused).toBe(1)
  })

  it('Esc cancels it, drawn or not, and the release after it does nothing; Enter still picks the tab', () => {
    const { notes, moves, view } = dragging()
    act(() => {
      fireEvent.pointerMove(notes, at(10))
      fireEvent.keyDown(notes, { key: 'Escape' })
      fireEvent.pointerUp(notes, at(10))
    })
    fireEvent.click(notes, { detail: 1 })
    expect(moves).toEqual([])
    expect(view.focused).toBe(1)
    fireEvent.click(notes, { detail: 0 })
    expect(view.focused).toBe(4)
  })
})

/** The desktop app's bridge, with the windows it reports. */
function bridgeOf(platform: 'mac' | 'linux', wins: OpenWindow[] = []): Bridge {
  return { platform, windows: () => Promise.resolve(wins), onWindows: () => () => {}, openProject: () => Promise.resolve(), quit: () => Promise.resolve() } as unknown as Bridge
}

async function openDropdown(bridge: Bridge | null) {
  const w = window(layoutOf(pane(1)), tabs, { start: 1 })
  renderInApp(w.wrap(<ProjectMenu bridge={bridge} />), { projects, tabs })
  await act(() => Promise.resolve())
  fireEvent.click(screen.getByRole('button', { name: /^Project:/ }))
  await act(() => Promise.resolve())
}

describe('a tab another agent opened', () => {
  it('its tooltip names the tab it was opened from; a tab the person opened says nothing of it', () => {
    const agent = { agent: 'claude', label: 'Claude Code', mark: 'C', status: 'waiting' as const, isolated: false, queued: 0, freshOffer: false }
    const lead = tab(1, 'lead', { kind: 'agent', agent })
    const opened = tab(2, 'reviewer', { kind: 'agent', agent: { ...agent, name: 'reviewer', openedBy: 1 } })
    const w = window(layoutOf(pane(1), pane(2)), [lead, opened], { start: 1 })
    renderInApp(w.wrap(<TabRow />), { projects, tabs: [lead, opened] })
    expect(screen.getByRole('tab', { name: /reviewer/ }).title).toContain('reviewer · agent. Opened by the agent in lead.')
    expect(screen.getByRole('tab', { name: /lead/ }).title).not.toContain('Opened by')
  })
})

describe('Split ›', () => {
  it('brings a plugin view beside the terminal, as it brings another terminal', async () => {
    const moved: unknown[] = []
    const pad = { placement: 6, plugin: 'dev.x.pad', pluginName: 'Pad', view: 'pad', place: 'tab', title: 'Pad', backend: 'up', dirty: false, hosts: ['tab'] } as ViewInfo
    const w = window(layoutOf(pane(1), { kind: 'view', placement: 6 }), tabs, { start: 1, views: [pad], actions: { move: async (item, to) => (moved.push([item, to]), null) } })
    renderInApp(w.wrap(<TabRow />), { projects, tabs })
    fireEvent.contextMenu(screen.getByRole('tab', { name: /^lead/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /^Split/ }))
    await act(async () => fireEvent.click(screen.getByRole('menuitem', { name: 'Pad, to the right' })))
    expect(moved).toEqual([[{ kind: 'view', placement: 6 }, { kind: 'beside', pane: 1, side: 'right' }]])
  })

  it('a split holding a view is named with the view’s title in its menu, as on its tab', () => {
    const pad = { placement: 6, plugin: 'dev.x.pad', pluginName: 'Pad', view: 'pad', place: 'tab', title: 'Pad', backend: 'up', dirty: false, hosts: ['tab'] } as ViewInfo
    const w = window(layoutOf({ kind: 'split', id: 's', axis: 'row', children: [pane(1), { kind: 'view', placement: 6 }] }), tabs, { start: 1, views: [pad] })
    renderInApp(w.wrap(<TabRow />), { projects, tabs })
    fireEvent.contextMenu(screen.getByRole('tab', { name: /^lead \+ Pad/ }))
    expect(screen.getByText('◫ Split “lead + Pad”')).toBeTruthy()
  })
})

const buttons = (el: HTMLElement) => [...el.querySelectorAll('button')].map((b) => b.textContent)

describe('the bar and the head of the centre’s card', () => {
  const pad = { placement: 6, plugin: 'dev.x.pad', pluginName: 'Pad', view: 'pad', place: 'tab', title: 'Pad', backend: 'up', dirty: false, hosts: ['tab'] } as ViewInfo
  const shown = (o: { guest?: boolean; phone?: boolean } = {}) => {
    const w = window(layoutOf(pane(1), { kind: 'view', placement: 6 }), tabs, { views: [pad], ...o })
    w.view.showView(6)
    const { container } = renderInApp(w.wrap(<><Bar /><Centre /></>), { projects, tabs })
    return { title: container.querySelector<HTMLElement>('.bar > .titlerow')!, bar: container.querySelector<HTMLElement>('.bar')!, card: container.querySelector<HTMLElement>('main.centre')! }
  }

  it('the bar is one row: the project, Share and the panels; the tabs and + are the head of the card, before what they show', () => {
    const { title, bar, card } = shown()
    expect([...bar.children].filter((c) => c.tagName === 'DIV')).toEqual([title])
    expect(title.querySelector('.proj')).toBeTruthy()
    expect(buttons(title)).toContain('Share')
    expect(bar.querySelector('[role="tab"], .plus')).toBeNull()
    const head = card.firstElementChild as HTMLElement
    expect(head.className).toBe('tabline')
    expect(head.querySelectorAll('[role="tab"]').length).toBe(2)
    expect(head.querySelector('.plus')).toBeTruthy()
    expect(head.nextElementSibling?.firstElementChild?.getAttribute('role')).toBe('tabpanel')
    // Nothing of the title row is left in the tab row.
    expect(head.querySelector('.proj')).toBeNull()
  })

  it('on a phone the card is what is under the tabs; they are the same row, with what was being typed in it', () => {
    const w = window(layoutOf(pane(1), pane(2)), tabs, { start: 1 })
    const { container } = renderInApp(w.wrap(<><Bar /><Centre /></>), { projects, tabs })
    const cards = () => [...container.querySelectorAll('.card')].map((e) => e.className)
    const row = container.querySelector('.tabline')
    expect(cards()).toEqual(['centre card'])
    fireEvent.doubleClick(screen.getByRole('tab', { name: /^lead/ }))
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rename lead' })
    fireEvent.change(field, { target: { value: 'half' } })
    for (const on of [true, false]) {
      w.phone(on)
      expect(cards()).toEqual([on ? 'cbody card' : 'centre card'])
      expect(container.querySelector('.tabline')).toBe(row)
      expect([screen.getByRole('textbox', { name: 'Rename lead' }) === field, field.value, document.activeElement === field]).toEqual([true, 'half', true])
    }
  })

  it('a guest’s: the project and its chip in the bar, the shared tabs in the card; no +, no Share', () => {
    const { title, card } = shown({ guest: true })
    expect(title.textContent).toContain('Guest · read only')
    expect(buttons(title)).not.toContain('Share')
    expect(card.querySelectorAll('.tabline [role="tab"]').length).toBe(2)
    expect(card.querySelector('.tabline .plus')).toBeNull()
  })
})

describe('the project dropdown', () => {
  it('quit is in the dropdown on Linux', async () => {
    await openDropdown(bridgeOf('linux'))
    expect(screen.getByRole('menuitem', { name: /Quit agentloft/ })).toBeTruthy()
    cleanup()
    await openDropdown(bridgeOf('mac'))
    expect(screen.queryByRole('menuitem', { name: /Quit agentloft/ })).toBeNull()
    cleanup()
    await openDropdown(null)
    expect(screen.queryByRole('menuitem', { name: /Quit agentloft/ })).toBeNull()
  })

  it('other windows are told in the app only', async () => {
    await openDropdown(bridgeOf('mac', [{ window: 1, project: 'p1', here: true }, { window: 2, project: 'p2', here: false }]))
    expect(screen.getByRole('menuitemradio', { name: /tidepool/ }).textContent).toMatch(/in window 2/i)
    cleanup()
    await openDropdown(null)
    expect(screen.getByRole('menuitemradio', { name: /tidepool/ }).textContent).not.toMatch(/window/i)
  })
})

const file = (id: number, over: Partial<FileInfo> = {}): FileInfo => ({ id, project: 'p1', path: `src/${'abc'[id - 1]}.ts`, opener: { kind: 'card' }, preview: false, generation: 1, ...over })
const fileAt = (id: number) => ({ kind: 'file' as const, file: id })

describe('a file’s tab', () => {
  it('a preview says so, and a double click keeps it; a kept one does nothing', () => {
    const kept: number[] = []
    const w = window(layoutOf(fileAt(1), fileAt(2)), [], { files: [file(1, { preview: true }), file(2)], actions: { keepFile: (f) => void kept.push(f) } })
    renderInApp(w.wrap(<TabRow />), { projects })
    const preview = screen.getByRole('tab', { name: 'a.ts' })
    expect(preview.classList.contains('preview')).toBe(true)
    expect(preview.title).toContain('src/a.ts')
    expect(preview.getAttribute('aria-description')).toContain('preview')
    fireEvent.doubleClick(screen.getByRole('tab', { name: 'b.ts' }))
    fireEvent.doubleClick(preview)
    expect(kept).toEqual([1])
  })

  it('one an agent opened is marked, in a group too, and says who opened it', () => {
    const agent = tab(4, 'lead')
    const w = window(layoutOf(pane(4), fileAt(1), { kind: 'group', id: 'g', members: [fileAt(2), fileAt(3)] }), [agent], { start: 4, files: [file(1, { openedBy: 4 }), file(2), file(3)], news: ['f1', 'f3'] })
    renderInApp(w.wrap(<TabRow />), { projects, tabs: [agent] })
    expect(screen.getByRole('tab', { name: /a\.ts/ }).textContent).toContain('new')
    expect(screen.getByRole('tab', { name: /a\.ts/ }).title).toContain('Opened by lead')
    expect(screen.getByRole('tab', { name: /b\.ts/ }).textContent).toContain('new')
    expect(screen.getByRole('tab', { name: /lead/ }).getAttribute('aria-selected')).toBe('true')
  })
})
