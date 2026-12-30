import type { ActionInfo, Layout, PluginInfo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import { HereContext, WinContext, type Win } from '../context.ts'
import { setOwn } from '../own.ts'
import type { Actions } from '../main/actions.ts'
import { Switcher } from '../main/Switcher.tsx'
import { ActionGroups, HoverButtons, PluginButtonsMenu, PluginMenuItems } from './ActionButtons.tsx'
import { actionsAt, byPlugin, paletteActions, sameTarget } from './actions.ts'
import { acts } from './gesture.ts'
import { PluginNotices } from './notices.tsx'
import { pluginRows } from './Palette.tsx'
import { NO_PANEL_STATE } from '../main/panelStore.ts'

afterEach(cleanup)
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  }
})

const P = (id: string, name: string) => ({ id, name }) as PluginInfo
const PLUGINS = [P('dev.x.review', 'Reviewer'), P('dev.x.notes', 'Notes')]
const action = (over: Partial<ActionInfo> & Pick<ActionInfo, 'plugin' | 'action' | 'place' | 'targets'>): ActionInfo => ({ label: over.action, ...over })

const review = action({ plugin: 'dev.x.review', action: 'review', label: 'Review', icon: 'search', place: 'terminalHover', targets: [{ target: { terminal: 3 } }, { target: { terminal: 4 }, hidden: true }] })
const again = action({ plugin: 'dev.x.review', action: 'again', label: 'Review again', place: 'tabMenu', targets: [{ target: { terminal: 3 }, busy: true }] })
const note = action({ plugin: 'dev.x.notes', action: 'note', label: 'Note', place: 'tabMenu', targets: [{ target: { terminal: 3 }, label: 'Note this tab', badge: '2' }] })
const pull = (badge?: string) => action({ plugin: 'dev.x.review', action: `pull${badge ?? ''}`, label: 'Pull', icon: 'search', place: 'viewFrame', targets: [{ target: { view: 5 }, ...(badge ? { badge } : {}) }] })

describe('which actions a place shows', () => {
  it('a target is one by what it names', () => {
    expect(sameTarget({ terminal: 3 }, { terminal: 3 })).toBe(true)
    expect(sameTarget({ terminal: 3 }, { view: 3 })).toBe(false)
    expect(sameTarget({ overlay: { type: 'file', data: { a: 1, b: [2] } } }, { overlay: { type: 'file', data: { a: 1, b: [2] } } })).toBe(true)
    expect(sameTarget({ overlay: { type: 'file', data: 1 } }, { overlay: { type: 'diff', data: 1 } })).toBe(false)
    expect(sameTarget({ project: 'p1' }, { project: 'p2' })).toBe(false)
  })

  it('only its place, only its target, never a hidden one; the target’s own label and state win', () => {
    const all = [review, again, note]
    expect(actionsAt(all, PLUGINS, 'terminalHover', { terminal: 3 }, 'p1').map((s) => s.label)).toEqual(['Review'])
    expect(actionsAt(all, PLUGINS, 'terminalHover', { terminal: 4 }, 'p1')).toEqual([])
    expect(actionsAt(all, PLUGINS, 'terminalHover', { terminal: 9 }, 'p1')).toEqual([])
    const menu = actionsAt(all, PLUGINS, 'tabMenu', { terminal: 3 }, 'p1')
    expect(menu.map((s) => [s.label, s.disabled, s.busy, s.badge])).toEqual([
      ['Review again', true, true, undefined],
      ['Note this tab', false, false, '2'],
    ])
    expect(byPlugin(menu).map((g) => g.pluginName)).toEqual(['Reviewer', 'Notes'])
  })

  it('a typed overlay’s state is this project’s: the same data in another project has its own', () => {
    const file = { overlay: { type: 'file', data: { path: 'README.md' } } }
    const open = action({
      plugin: 'dev.x.notes',
      action: 'open',
      place: 'overlayToolbar',
      targets: [
        { target: file, project: 'p2', badge: '9', disabled: true },
        { target: file, project: 'p1', badge: '1' },
      ],
    })
    expect(actionsAt([open], PLUGINS, 'overlayToolbar', file, 'p1').map((s) => [s.badge, s.disabled])).toEqual([['1', false]])
    expect(actionsAt([open], PLUGINS, 'overlayToolbar', file, 'p2').map((s) => [s.badge, s.disabled])).toEqual([['9', true]])
    expect(actionsAt([open], PLUGINS, 'overlayToolbar', file, 'p3')).toEqual([])
  })

  it('a palette action aims at the selected tab when it lists it, else at the project', () => {
    const both = action({ plugin: 'dev.x.notes', action: 'n', place: 'palette', targets: [{ target: { project: 'p1' } }, { target: { terminal: 3 } }] })
    const proj = action({ plugin: 'dev.x.review', action: 'r', place: 'palette', targets: [{ target: { project: 'p1' } }] })
    const other = action({ plugin: 'dev.x.review', action: 'o', place: 'palette', targets: [{ target: { project: 'p2' } }] })
    expect(paletteActions([both, proj, other], PLUGINS, 'p1', 3).map((s) => s.target)).toEqual([{ terminal: 3 }, { project: 'p1' }])
    expect(paletteActions([both], PLUGINS, 'p1', null).map((s) => s.target)).toEqual([{ project: 'p1' }])
  })

  it('a palette row shows the key the person gave it; a busy one is marked and presses nothing', () => {
    const pressed: string[] = []
    const a = action({ plugin: 'dev.x.notes', action: 'n', label: 'New note', place: 'palette', targets: [{ target: { project: 'p1' } }] })
    const b = action({ plugin: 'dev.x.review', action: 'r', label: 'Review', place: 'palette', targets: [{ target: { project: 'p1' }, busy: true }] })
    setOwn({ pluginKeys: [{ plugin: 'dev.x.notes', action: 'n', shortcut: { code: 'KeyN', ctrl: true, alt: true, shift: false, meta: false } }] })
    const rows = pluginRows({ actions: [a, b], plugins: PLUGINS }, 'p1', null, (s) => pressed.push(s.action))
    expect(rows.map((r) => [r.label, r.plugin?.name, r.plugin?.off, r.key !== null])).toEqual([
      ['New note', 'Notes', undefined, true],
      ['Review', 'Reviewer', 'busy', false],
    ])
    for (const r of rows) r.run()
    expect(pressed).toEqual(['n'])
    expect(pluginRows({ actions: [a], plugins: PLUGINS }, null, null, () => {})).toEqual([])
  })
})

const EMPTY: Layout = { main: [], left: [], right: [], bottom: [], overlays: [], slots: [] }

function inWindow(ui: ReactNode, opts: { actions: ActionInfo[]; guest?: boolean; tabs?: TabInfo[]; layout?: Layout; answer?: (method: string) => unknown; live?: boolean }) {
  const notices: string[] = []
  const tabs = opts.tabs ?? [tab(3, 'server')]
  const win: Win = {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: opts.layout ?? EMPTY,
    tabs: new Map(tabs.map((t) => [t.terminal, t])),
    views: new Map(),
    pages: new Map(),
    rooms: new Map(),
    files: new Map(),
    news: new Set(),
    view: { selected: null, shown: {}, focused: 3, shownTab: null, onChange: () => () => {}, show: () => {}, showView: () => {}, showPage: () => {}, showRoom: () => {}, showFile: () => {} },
    guest: opts.guest ?? false,
    panels: NO_PANEL_STATE,
    panelStore: null,
    actions: {} as Actions,
    ask: () => {},
    notice: (t) => void notices.push(t),
    notices: new PluginNotices(),
  }
  const r = renderInApp(
    <WinContext.Provider value={win}>
      <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>{ui}</HereContext.Provider>
    </WinContext.Provider>,
    { plugins: PLUGINS, actions: opts.actions, guest: opts.guest ?? false, tabs, ...(opts.answer ? { answer: opts.answer } : {}), ...(opts.live ? { live: true, settings: {} as never } : {}) },
  )
  return { ...r, notices }
}

describe('the plugins’ buttons in core’s places', () => {
  it('the hover corner presses its action on the terminal, with the plugin named', async () => {
    const { calls } = inWindow(<HoverButtons terminal={3} title="server" />, { actions: [review] })
    const bar = screen.getByRole('toolbar', { name: 'Terminal actions for server' })
    const b = within(bar).getByRole('button', { name: 'Review' })
    expect(b.dataset.action).toBe('dev.x.review/review')
    expect(b.title).toBe('Review · added by Reviewer')
    const own = vi.spyOn(acts, 'own')
    fireEvent.click(b)
    await act(async () => {})
    expect(own, 'the press is no page’s').toHaveBeenCalledOnce()
    expect(calls).toContainEqual({ method: 'action.press', params: { project: 'p1', plugin: 'dev.x.review', action: 'review', target: { terminal: 3 } } })
  })

  it('the hover corner is icons alone, gone while the person types until the pointer moves', () => {
    inWindow(
      <div className="cpane" data-testid="pane">
        <textarea />
        <HoverButtons terminal={3} title="server" />
      </div>,
      { actions: [review] },
    )
    const bar = screen.getByRole('toolbar')
    expect(within(bar).getByRole('button', { name: 'Review' }).textContent).toBe('')
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'a' })
    expect(bar.dataset.typing).toBe('true')
    fireEvent.pointerMove(screen.getByTestId('pane'))
    expect(bar.dataset.typing).toBeUndefined()
  })

  it('a terminal no plugin adds to draws no corner', () => {
    inWindow(<HoverButtons terminal={4} title="t4" />, { actions: [review] })
    expect(screen.queryByRole('toolbar')).toBeNull()
  })

  it('a tab menu groups them under “From <plugin>”; a busy one is disabled', () => {
    inWindow(<PluginMenuItems place="tabMenu" target={{ terminal: 3 }} />, { actions: [again, note] })
    expect(screen.getAllByText(/^From /).map((e) => e.textContent)).toEqual(['From Reviewer', 'From Notes'])
    expect((screen.getByRole('menuitem', { name: 'Review again' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('menuitem', { name: /Note this tab/ }).getAttribute('data-action')).toBe('dev.x.notes/note')
  })

  it('a refused press is a notice in the plugin’s name', async () => {
    const { notices } = inWindow(<HoverButtons terminal={3} title="server" />, {
      actions: [review],
      answer: () => Promise.reject(new Error('the plugin is stopped')),
    })
    fireEvent.click(screen.getByRole('button', { name: 'Review' }))
    await act(async () => {})
    expect(notices).toEqual(['Reviewer: the plugin is stopped'])
  })

  it('a panel’s header has icons alone, and the badge stays beside its icon', () => {
    inWindow(<ActionGroups place="viewFrame" target={{ view: 5 }} icons />, { actions: [pull(), pull('3')] })
    expect(screen.getByRole('button', { name: 'Pull' }).textContent).toBe('')
    expect(screen.getByRole('button', { name: 'Pull, 3' }).textContent).toBe('3')
  })

  it('a guest gets no plugin button anywhere', () => {
    inWindow(
      <>
        <HoverButtons terminal={3} title="server" />
        <PluginMenuItems place="tabMenu" target={{ terminal: 3 }} />
        <ActionGroups place="tabSwitch" target={{ terminal: 3 }} />
      </>,
      { actions: [review, again, note, action({ plugin: 'dev.x.notes', action: 's', place: 'tabSwitch', targets: [{ target: { terminal: 3 } }] })], guest: true },
    )
    expect(document.querySelector('[data-action]')).toBeNull()
  })

  it('⌘. lists the terminal’s hover buttons as a menu, each with its plugin; none says so', async () => {
    HTMLElement.prototype.showPopover ??= function (this: HTMLElement) {
      this.setAttribute('data-open', '')
    }
    HTMLElement.prototype.hidePopover ??= function (this: HTMLElement) {
      this.removeAttribute('data-open')
    }
    const { calls } = inWindow(<PluginButtonsMenu terminal={3} title="server" onClose={() => {}} />, { actions: [review] })
    expect(screen.getByText('Buttons on server')).toBeTruthy()
    const item = screen.getByRole('menuitem', { name: /Review/ })
    expect(item.textContent).toBe('ReviewReviewer')
    fireEvent.click(item)
    await act(async () => {})
    expect(calls).toContainEqual({ method: 'action.press', params: { project: 'p1', plugin: 'dev.x.review', action: 'review', target: { terminal: 3 } } })
    cleanup()
    inWindow(<PluginButtonsMenu terminal={4} title="t4" onClose={() => {}} />, { actions: [review] })
    expect((screen.getByRole('menuitem', { name: 'No plugin adds a button to this terminal' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('switcher_shows_from_button: the selected row has its plugin’s tab-switch buttons', async () => {
    const sw = action({ plugin: 'dev.x.notes', action: 'jump', label: 'Jump to note', place: 'tabSwitch', targets: [{ target: { terminal: 3 } }, { target: { terminal: 5 } }] })
    const tabs = [tab(3, 'server'), tab(5, 'tests')]
    const layout: Layout = { ...EMPTY, main: [{ kind: 'pane', terminal: 3 }, { kind: 'pane', terminal: 5 }] }
    const { calls } = inWindow(<Switcher open onClose={() => {}} />, { actions: [sw], tabs, layout })
    await act(async () => {})
    const groups = screen.getAllByRole('group', { name: 'From Notes' })
    expect(groups).toHaveLength(1)
    const selected = screen.getByRole('option', { selected: true })
    expect(selected.parentElement?.contains(groups[0]!)).toBe(true)
    fireEvent.click(within(groups[0]!).getByRole('button', { name: 'Jump to note' }))
    await act(async () => {})
    const press = calls.find((c) => c.method === 'action.press')
    expect(press?.params).toMatchObject({ plugin: 'dev.x.notes', action: 'jump' })
  })
})

const replies = (t: number) => t === 3

describe('an action shown only on agents with replies', () => {
  const reply = action({
    plugin: 'dev.x.review',
    action: 'reply',
    label: 'Latest reply',
    place: 'terminalHover',
    only: 'agentReplies',
    targets: [{ target: { terminal: 3 } }, { target: { terminal: 5 } }],
  })

  it('shows on a terminal the rule allows, never on another, and the rule does not touch other actions', () => {
    expect(actionsAt([reply, review], PLUGINS, 'terminalHover', { terminal: 3 }, 'p1', replies).map((s) => s.label)).toEqual(['Latest reply', 'Review'])
    expect(actionsAt([reply], PLUGINS, 'terminalHover', { terminal: 5 }, 'p1', replies)).toEqual([])
    expect(actionsAt([reply], PLUGINS, 'terminalHover', { terminal: 3 }, 'p1')).toEqual([])
  })

  it('in a window: on an agent whose adapter has replies, not on a shell', async () => {
    const agentTab = tab(3, 'webhooks', { kind: 'agent', agent: { agent: 'claude', label: 'Claude', mark: 'C', status: 'waiting', isolated: false, queued: 0, freshOffer: false } })
    const agents = [{ id: 'claude', plugin: 'agentloft.claude', label: 'Claude', mark: 'C', state: 'ready', refuses: [], isolated: true, replies: true, models: [], efforts: [] }]
    inWindow(
      <>
        <HoverButtons terminal={3} title="webhooks" />
        <HoverButtons terminal={5} title="zsh" />
      </>,
      { actions: [reply], tabs: [agentTab, tab(5, 'zsh')], live: true, answer: (m) => (m === 'agents.list' ? { agents } : undefined) },
    )
    await act(async () => {})
    expect(screen.getByRole('toolbar', { name: 'Terminal actions for webhooks' })).toBeTruthy()
    expect(screen.queryByRole('toolbar', { name: 'Terminal actions for zsh' })).toBeNull()
  })
})
