import type { Layout, PluginInfo, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import data from '../../theme/themes.json'
import { clientDefaults } from '@agentloft/sdk/client-settings.ts'
import { appKeys, parse } from '@agentloft/sdk/keymap.ts'
import { setWhere, where } from '../keys.ts'
import { setOwn } from '../own.ts'
import { HereContext, WinContext, type Win } from '../context.ts'
import type { Actions } from '../main/actions.ts'
import { BarSlots } from './BarSlot.tsx'
import { pageSrc } from './ViewFrame.tsx'
import { SendSplit, SendToAgent, type SplitSend } from '../agents/SendHost.tsx'
import { Hosts } from './frames.ts'
import { SETTINGS_VIEW_MAX, SETTINGS_VIEW_MIN, SettingsView } from './SettingsView.tsx'
import { blobBase, clickEnds, CloseUnsaved, HostsContext, keysOf, pageTheme, toldTab, ViewHost, ViewLayer, windowPlacements } from './ViewHost.tsx'
import { NO_PANEL_STATE } from '../main/panelStore.ts'
import { PluginNotices } from './notices.tsx'

afterEach(cleanup)
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute('open')
  }
  // A popover menu, as the browser opens it: shown while open.
  HTMLElement.prototype.showPopover ??= function (this: HTMLElement) {
    this.setAttribute('data-open', '')
  }
  HTMLElement.prototype.hidePopover ??= function (this: HTMLElement) {
    this.removeAttribute('data-open')
  }
})

const view = (placement: number, over: Partial<ViewInfo> = {}): ViewInfo => ({
  placement,
  project: 'p1',
  plugin: 'dev.x.review',
  pluginName: 'Reviewer',
  view: 'review',
  place: 'tab',
  title: 'Review: webhook retries',
  backend: 'up',
  dirty: false,
  hosts: ['tab', 'zone'],
  ...over,
})

const LAYOUT: Layout = {
  main: [{ kind: 'pane', terminal: 1 }, { kind: 'view', placement: 5 }],
  left: [{ placement: 6 }],
  right: [],
  bottom: [{ terminal: 2 }],
  overlays: [{ placement: 7, opener: { kind: 'shell' } }],
  slots: [8],
}

/** The daemon's answer to an attach, as it always gives one: a test that does not answer it itself gets this. */
const ATTACHED = { instance: 1, url: '/v/tk0/dev.x.review@1.0.0/views/review/index.html', nonce: 'n0', from: { kind: 'person' } }

function inWindow(ui: ReactNode, opts: { views: ViewInfo[]; plugins?: PluginInfo[]; guest?: boolean; live?: boolean; answer?: (m: string, p: unknown) => unknown }) {
  const closed: number[] = []
  let shownTab: number | null = 1
  const heardOf = new Set<() => void>()
  /** The window shows another terminal's tab. */
  const showTab = (t: number | null) =>
    act(async () => {
      shownTab = t
      for (const cb of heardOf) cb()
      await new Promise((r) => setTimeout(r, 0))
    })
  const win: Win = {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: LAYOUT,
    tabs: new Map(),
    views: new Map(opts.views.map((v) => [v.placement, v])),
    pages: new Map(),
    rooms: new Map(),
    files: new Map(),
    news: new Set(),
    view: {
      selected: null, shown: {}, focused: null,
      get shownTab() {
        return shownTab
      },
      onChange: (cb) => (heardOf.add(cb), () => void heardOf.delete(cb)), show: () => {}, showView: () => {}, showPage: () => {}, showRoom: () => {}, showFile: () => {},
    },
    guest: opts.guest ?? false,
    panels: NO_PANEL_STATE,
    panelStore: null,
    actions: { closeView: (p: number) => void closed.push(p) } as unknown as Actions,
    ask: () => {},
    notice: () => {},
    notices: new PluginNotices(),
  }
  const hosts = new Hosts()
  const r = renderInApp(
    <WinContext.Provider value={win}>
      <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
        <HostsContext.Provider value={hosts}>{ui}</HostsContext.Provider>
      </HereContext.Provider>
    </WinContext.Provider>,
    {
      guest: opts.guest ?? false,
      live: opts.live ?? true,
      views: opts.views,
      ...(opts.plugins ? { plugins: opts.plugins } : {}),
      answer: ((m: string, p: unknown) => opts.answer?.(m, p) ?? (m === 'view.attach' ? ATTACHED : undefined)) as never,
    },
  )
  return { ...r, closed, hosts, showTab }
}

describe('a view in its host', () => {
  it('core’s header names the plugin first, then the view’s title, badge and meta; ✕ closes the view', () => {
    const { closed } = inWindow(<ViewHost placement={5} />, { views: [view(5, { badge: '2', meta: '3 files', dirty: true })] })
    const header = screen.getByRole('group', { name: 'Review: webhook retries' })
    expect(header.querySelector('.by')?.textContent).toBe('Reviewer')
    expect(header.querySelector('.by')?.getAttribute('title')).toBe('A view from the plugin Reviewer')
    expect(within(header).getByText('2').title).toBe('2 new')
    expect(within(header).getByText('3 files')).toBeTruthy()
    expect(within(header).getByRole('img', { name: 'not saved' })).toBeTruthy()
    fireEvent.click(within(header).getByRole('button', { name: 'Close Review: webhook retries' }))
    expect(closed).toEqual([5])
    expect(document.querySelector('.pane.view')?.getAttribute('data-plugin')).toBe('dev.x.review')
  })

  it('a title with markup is text', () => {
    inWindow(<ViewHost placement={5} />, { views: [view(5, { title: '<img src=x onerror=alert(1)>' })] })
    expect(document.querySelector('.vh img')).toBeNull()
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy()
  })

  it('a guest gets no ✕ and no plugin buttons', () => {
    inWindow(<ViewHost placement={5} />, { views: [view(5)], guest: true })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('the host keeps a place, and the layer attaches the view and draws its page there, sandboxed', async () => {
    const { calls, hosts } = inWindow(
      <>
        <ViewHost placement={5} />
        <ViewLayer placements={[5]} />
      </>,
      {
        views: [view(5)],
        answer: (m) => (m === 'view.attach' ? { instance: 3, url: '/v/tk1/dev.x.review@1.0.0/views/review/index.html#al=n1.hearth.dark', nonce: 'n1', from: { kind: 'person' } } : {}),
      },
    )
    await act(async () => {})
    expect(hosts.get(5)).toBe(document.querySelector('.pane.view .vplace'))
    expect(calls).toContainEqual({ method: 'view.attach', params: { placement: 5, look: { theme: 'hearth', scheme: 'light' } } })
    const frame = document.querySelector<HTMLIFrameElement>('.frame-layer .vframe[data-placement="5"] iframe')!
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    expect(frame.getAttribute('src')).toMatch(/^\/v\/tk1\/dev\.x\.review@1\.0\.0\/views\/review\/index\.html#al=n1\.hearth\.light$/)
    expect(frame.title).toBe('Review: webhook retries, a view from Reviewer')
    // Shown in this window: the daemon is told, for its instance.
    await act(async () => {})
    expect(calls).toContainEqual({ method: 'view.shown', params: { placement: 5, instance: 3, shown: true } })
  })
})

describe('which views a layer draws', () => {
  it('the_guest_view_draws_only_main_tab_views', () => {
    expect(windowPlacements(LAYOUT, true, new Map(), new Map())).toEqual([5])
    // The owner's window layer: the tab row's, the panels' and the bar's slots; overlays are their dialog's.
    expect(windowPlacements(LAYOUT, false, new Map(), new Map())).toEqual([5, 6, 8])
  })

  it('the page’s address carries one fragment, this window’s, in place of the daemon’s', () => {
    expect(pageSrc('/v/t/a@1.0.0/views/v/index.html#al=n.hearth.dark', 'n', { name: 'hearth', scheme: 'light' })).toBe('/v/t/a@1.0.0/views/v/index.html#al=n.hearth.light')
    expect(pageSrc('/v/t/a@1.0.0/views/v/index.html', 'n', { name: 'hearth', scheme: 'dark' })).toBe('/v/t/a@1.0.0/views/v/index.html#al=n.hearth.dark')
  })

  it('a page’s blobs are beside its ticket', () => {
    expect(blobBase('/v/tk1/dev.x.review@1.0.0/views/review/index.html')).toBe('/v/tk1/blob')
    expect(blobBase('/elsewhere')).toBe('')
  })
})

const plug = (...keys: string[]) => ({ permissions: keys.map((key) => ({ key, tone: 'other', text: [] })) }) as unknown as PluginInfo
const may = (...keys: string[]) => clickEnds(plug(...keys))

describe('whether a click in a page ends with its message', () => {
  it('it does for a plugin that opens files; not for one that opens links, signs in, or may hand the click on to a service', () => {
    expect(may('p:files.open')).toBe(true)
    expect(may('p:files.open', 'sp:mail')).toBe(true)
    expect(may('p:files.open', 'p:links.open')).toBe(false)
    expect(may('p:files.open', 'su:inbox-source')).toBe(false)
    // Its own sign-in page: a browser that no longer knows of the click would block it.
    expect(may('p:files.open', 'oauth:accounts.example.com')).toBe(false)
    expect(may()).toBe(false)
    expect(clickEnds(undefined)).toBe(false)
    // A link in a document, for the same click as a message to the backend.
    expect(clickEnds(plug('p:files.open'), true)).toBe(false)
  })
})

describe('closing a view that is not saved', () => {
  it('asks in its plugin’s words: close without saving, or go back to it', () => {
    const answers: boolean[] = []
    inWindow(<CloseUnsaved asked={{ placement: 5 }} view={view(5, { dirty: true })} onAnswer={(c) => void answers.push(c)} />, { views: [view(5)] })
    expect(screen.getByRole('dialog', { name: 'Close Review: webhook retries?' })).toBeTruthy()
    expect(screen.getByText('Reviewer says Review: webhook retries has changes that are not saved. Closing the view loses them.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Go back to it' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close without saving' }))
    expect(answers).toEqual([false, true])
  })
})

describe('a slot in the bar', () => {
  it('core’s button names the plugin and its menu hides the slot; the page’s place is kept for the layer', () => {
    const { closed, hosts } = inWindow(<BarSlots />, { views: [view(8, { place: 'slot', hosts: ['slot'] })] })
    const by = screen.getByRole('button', { name: 'Reviewer, in the bar' })
    expect(hosts.get(8)).toBe(document.querySelector('.slot .vplace'))
    fireEvent.click(by)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Hide from the bar' }))
    expect(closed).toEqual([8])
  })

  it('a guest has no slots', () => {
    inWindow(<BarSlots />, { views: [view(8)], guest: true })
    expect(document.querySelector('.slot')).toBeNull()
  })
})

describe('a plugin’s settings view', () => {
  it('is drawn under its rows with core’s heading, outside any project window, and attached', async () => {
    const { calls } = renderInApp(<SettingsView placement={9} />, {
      live: true,
      views: [view(9, { place: 'settings', title: 'Rules', hosts: ['settings'] })],
      answer: ((m: string) => (m === 'view.attach' ? { instance: 1, url: '/v/tk2/dev.x.review@1.0.0/views/rules/index.html', nonce: 'n2', from: { kind: 'person' } } : {})) as never,
    })
    await act(async () => {})
    const section = screen.getByRole('region', { name: 'Rules' })
    expect(within(section).getByText('Drawn by Reviewer.')).toBeTruthy()
    expect(section.querySelector('.al-set-card.sv .vplace')).not.toBeNull()
    expect(calls).toContainEqual({ method: 'view.attach', params: { placement: 9, look: { theme: 'hearth', scheme: 'light' } } })
    expect(document.querySelector('.vframe[data-placement="9"] iframe')?.getAttribute('src')).toMatch(/^\/v\/tk2\/.*#al=n2\./)
  })

  it('sizes to the height its page says its content has, within bounds', async () => {
    renderInApp(<SettingsView placement={9} />, {
      live: true,
      views: [view(9, { place: 'settings', title: 'Rules', hosts: ['settings'] })],
      answer: ((m: string) => (m === 'view.attach' ? { instance: 1, url: '/v/tk2/dev.x.review@1.0.0/views/rules/index.html', nonce: 'n2', from: { kind: 'person' } } : {})) as never,
    })
    await act(async () => {})
    const place = document.querySelector<HTMLElement>('.al-set-card.sv .vplace')!
    // Until the page says, the stylesheet's height.
    expect(place.style.height).toBe('')
    const port = await pagePort(document.querySelector<HTMLIFrameElement>('.vframe[data-placement="9"] iframe')!, 'n2')
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'height', px: 420 })
    await settle()
    expect(place.style.height).toBe('420px')
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'height', px: 9000 })
    await settle()
    expect(place.style.height).toBe(`${SETTINGS_VIEW_MAX}px`)
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'height', px: 3 })
    await settle()
    expect(place.style.height).toBe(`${SETTINGS_VIEW_MIN}px`)
    port.close()
  })

  it('keeps the space before the next group: its frame layer is inside its own group', () => {
    renderInApp(
      <>
        <SettingsView placement={9} />
        <section className="al-set-group" aria-label="Permissions" />
      </>,
      { live: true, views: [view(9, { place: 'settings', title: 'Rules', hosts: ['settings'] })], answer: ((m: string) => (m === 'view.attach' ? ATTACHED : {})) as never },
    )
    expect(screen.getByRole('region', { name: 'Rules' }).nextElementSibling).toBe(screen.getByRole('region', { name: 'Permissions' }))
  })
})

describe('the keys a view’s page keeps', () => {
  it('its plugin’s declared chords, less any the app or the person already has', () => {
    setWhere({ preset: 'ctrl', plugins: [{ plugin: 'dev.x.review', action: 'next', shortcut: { code: 'KeyN', ctrl: true, alt: true, shift: false, meta: false } }] })
    const app = appKeys(where())[0]!
    const fmt = (k: typeof app) => [k.ctrl && 'Ctrl', k.alt && 'Alt', k.shift && 'Shift', k.meta && 'Meta', k.code].filter(Boolean).join('+')
    const free = { code: 'KeyJ', ctrl: false, alt: true, shift: true, meta: false }
    expect(appKeys(where()).map(fmt)).not.toContain('Alt+Shift+KeyJ')
    const keys = keysOf(view(5, { keys: ['Alt+Shift+KeyJ', fmt(app), 'Ctrl+Alt+KeyN'] }), where())
    expect(keys.declared).toEqual([free])
    expect(keysOf(view(5), where()).declared).toEqual([])
  })

  it('the key for bold only for an opener that writes, in a file that can be changed', () => {
    const w = { ...where(), preset: 'cmd' as const, keys: {}, entries: [], plugins: [] }
    const told = (write: boolean, typed: boolean) => 'bold' in keysOf(view(5, { file: { file: 3, generation: 1, write } }), w, false, typed)
    expect(told(true, true)).toBe(true)
    expect(told(true, false)).toBe(false)
    expect(told(false, true)).toBe(false)
    expect(keysOf(view(5), w, false, true)).not.toHaveProperty('bold')
  })
})

/** Lets what a page posted on its port arrive. */
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))))

/** Gives the frame a page window and says ready from it: the port the page gets. */
async function pagePort(f: HTMLIFrameElement, nonce: string): Promise<MessagePort> {
  const ports: MessagePort[] = []
  const win = { postMessage: (_m: unknown, _o: string, t?: Transferable[]) => void ports.push(t![0] as MessagePort) }
  Object.defineProperty(f, 'contentWindow', { value: win })
  await act(async () => void dispatchEvent(new MessageEvent('message', { data: { type: 'al-ready', nonce }, source: win as never })))
  const port = ports[0]!
  port.start()
  return port
}

/** Everything the page is sent from now on. */
function heard(port: MessagePort): Record<string, unknown>[] {
  const got: Record<string, unknown>[] = []
  port.addEventListener('message', (e) => void got.push(e.data as Record<string, unknown>))
  return got
}

/** How many times a view was attached. */
const attaches = (calls: { method: string }[]) => calls.filter((c) => c.method === 'view.attach').length
/** A new place for a view, as a split or a panel draws one. */
const place = () => document.body.appendChild(document.createElement('div'))

describe('a page and the window’s connection', () => {
  const ATTACH = { instance: 3, url: '/v/tk1/dev.x.review@1.0.0/views/review/index.html#al=n1.hearth.dark', nonce: 'n1', from: { kind: 'person' } }
  const both = (
    <>
      <ViewHost placement={5} />
      <ViewLayer placements={[5]} />
    </>
  )

  it('loads its page once: moving the view to another host (a split, a panel) moves the same frame, no second load', async () => {
    const { calls, hosts } = inWindow(<ViewLayer placements={[5]} />, { views: [view(5)], answer: (m) => (m === 'view.attach' ? ATTACH : {}) })
    await act(async () => void hosts.set(5, place()))
    const frame = document.querySelector<HTMLIFrameElement>('.vframe[data-placement="5"] iframe')!
    const src = frame.getAttribute('src')
    expect(src).toContain('/v/tk1/')
    for (let i = 0; i < 2; i++) {
      await act(async () => void hosts.set(5, place()))
      expect(document.querySelector('.vframe[data-placement="5"] iframe')).toBe(frame)
    }
    expect(frame.getAttribute('src')).toBe(src)
    expect(attaches(calls)).toBe(1)
  })

  it('is attached only once the window is connected, and afresh on each new connection', async () => {
    const { calls, setClient } = inWindow(both, { views: [view(5)], live: false, answer: (m) => (m === 'view.attach' ? ATTACH : {}) })
    await act(async () => {})
    expect(attaches(calls)).toBe(0)
    expect(screen.getByText('Connecting to agentloft…')).toBeTruthy()
    await act(async () => setClient('new'))
    expect(attaches(calls)).toBe(1)
    expect(document.querySelector('.vframe[data-placement="5"] iframe')).not.toBeNull()
    // The daemon went away and came back: the old instance is gone with its connection.
    await act(async () => setClient(null))
    expect(document.querySelector('.vframe[data-placement="5"] iframe')).toBeNull()
    await act(async () => setClient('new'))
    expect(attaches(calls)).toBe(2)
  })

  it('a page hears at once that a New tab menu entry got or lost the key for bold', async () => {
    const { hosts, update } = inWindow(both, {
      views: [view(5, { file: { file: 3, generation: 1, write: true } })],
      answer: (m) => (m === 'view.attach' ? ATTACH : {}),
    })
    act(() => {
      setOwn({ ...clientDefaults(where().mac), preset: 'cmd' })
      hosts.setFile(3, { generation: 1, name: 'a.md', readOnly: false, read: async () => ({ text: '' }), drawn: () => {} })
    })
    await act(async () => {})
    const port = await pagePort(document.querySelector<HTMLIFrameElement>('.vframe[data-placement="5"] iframe')!, 'n1')
    const got = heard(port)
    const menu = (newTabMenu: unknown[]) => update((m) => ({ ...m, settings: { ...m.settings, newTabMenu } as typeof m.settings }))
    const bold = () => got.findLast((x) => x.t === 'init' || x.t === 'keys')?.['bold']
    await settle()
    const B = parse('Meta+KeyB')
    expect(bold()).toEqual(B)
    menu([{ id: 'logs', shortcut: B, scope: { kind: 'all' } }])
    await settle()
    expect(bold()).toBeUndefined()
    menu([])
    await settle()
    expect(bold()).toEqual(B)
    port.close()
  })

  it('a post with its id is answered done, or with the daemon’s code and reason when refused; a request, with its re', async () => {
    const gone = Object.assign(new Error('unavailable: that page is gone'), { code: 'unavailable', reason: 'pageGone' })
    const { calls } = inWindow(both, {
      views: [view(5)],
      answer: (m, p) => {
        if (m === 'view.attach') return ATTACH
        if (m === 'view.post' && (p as { data: { n: number } }).data.n === 2) throw gone
        return {}
      },
    })
    await act(async () => {})
    const port = await pagePort(document.querySelector<HTMLIFrameElement>('.vframe[data-placement="5"] iframe')!, 'n1')
    const got = heard(port)
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    for (const m of [{ t: 'msg', data: { n: 1 }, post: 11 }, { t: 'msg', data: { n: 2 }, post: 12 }, { t: 'msg', data: { n: 2 }, req: 13 }]) port.postMessage(m)
    await act(async () => {
      for (let i = 0; i < 10 && got.filter((x) => x.t === 'done' || x.re !== undefined).length < 3; i++) await new Promise((r) => setTimeout(r, 0))
    })
    expect(calls.filter((c) => c.method === 'view.post')).toHaveLength(3)
    expect(got).toContainEqual({ t: 'done', id: 11 })
    expect(got).toContainEqual({ t: 'done', id: 12, error: { code: 'unavailable', reason: 'pageGone', message: 'unavailable: that page is gone' } })
    expect(got).toContainEqual({ t: 'msg', data: null, re: 13, error: { code: 'unavailable', reason: 'pageGone', message: 'unavailable: that page is gone' } })
    port.close()
  })

  it('a page’s Send to agent reaches the window’s popover with its view and plugin, and the page hears the answer', async () => {
    const asked: unknown[] = []
    const send = (placement: number, plugin: string, ask: unknown) => (asked.push([placement, plugin, ask]), Promise.resolve({ code: 'cancelled' }))
    inWindow(<SendToAgent.Provider value={send}>{both}</SendToAgent.Provider>, { views: [view(5)], answer: (m) => (m === 'view.attach' ? ATTACH : {}) })
    await act(async () => {})
    const port = await pagePort(document.querySelector<HTMLIFrameElement>('.vframe[data-placement="5"] iframe')!, 'n1')
    const got = heard(port)
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'act', id: 4, act: { kind: 'sendToAgent', text: 'hi', to: 3 } })
    await act(async () => {
      for (let i = 0; i < 10 && !got.some((x) => x.id === 4); i++) await new Promise((r) => setTimeout(r, 0))
    })
    expect(asked).toEqual([[5, 'Reviewer', { text: 'hi', to: 3 }]])
    expect(got.find((x) => x.id === 4)).toMatchObject({ t: 'done', id: 4, error: { code: 'cancelled' } })
    port.close()
  })

  it('a view with notes has no send of its own: its page’s ask is refused, and no popover hears of it', async () => {
    const asked: unknown[] = []
    const send = (...ask: unknown[]) => (asked.push(ask), Promise.resolve(null))
    const { hosts } = inWindow(<SendToAgent.Provider value={send}>{both}</SendToAgent.Provider>, { views: [{ ...view(5), notes: { key: 'm1', kind: 'Mail' } }], answer: (m) => (m === 'view.attach' ? ATTACH : {}) })
    // Its page waits for the pane that takes the notes.
    await act(async () => void (await import('./notes/ItemPane.tsx')))
    await act(async () => {})
    expect(hosts.notesOf(5)).not.toBeNull()
    const port = await pagePort(document.querySelector<HTMLIFrameElement>('.vframe[data-placement="5"] iframe')!, 'n1')
    const got = heard(port)
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage({ t: 'act', id: 4, act: { kind: 'sendToAgent', text: 'hi' } })
    await act(async () => {
      for (let i = 0; i < 10 && !got.some((x) => x.id === 4); i++) await new Promise((r) => setTimeout(r, 0))
    })
    expect(asked).toEqual([])
    expect(got.find((x) => x.id === 4)).toMatchObject({ error: { code: 'refused', reason: 'notAllowed' } })
    port.close()
  })

  const reader = { id: 'dev.x.review', permissions: [{ key: 'p:terminals.read', tone: 'other', text: [] }] } as unknown as PluginInfo
  /** What the page of a view hears of the tab on show, as the person goes from 1 to 2 and to none. */
  const toldTabs = async (opts: { view?: Partial<ViewInfo>; plugins: PluginInfo[]; guest?: boolean; page?: boolean }) => {
    const { showTab } = inWindow(both, { views: [view(5, opts.view)], plugins: opts.plugins, guest: opts.guest ?? false, answer: (m) => (m === 'view.attach' ? { ...ATTACH, ...(opts.page === false ? {} : { shownTab: true }) } : {}) })
    await act(async () => {})
    const port = await pagePort(document.querySelector<HTMLIFrameElement>('.vframe[data-placement="5"] iframe')!, 'n1')
    const got = heard(port)
    for (const t of [1, 2, 2, null]) await showTab(t)
    await settle()
    port.close()
    expect(got.some((x) => x.t === 'init')).toBe(true)
    return got.flatMap((x) => (x.t === 'shownTab' ? [x.terminal] : []))
  }

  it('the page hears which tab this window shows: as it opens, then on every change', async () => {
    expect(await toldTabs({ plugins: [reader] })).toEqual([1, 2, null])
  })

  it('nothing at all without the right the daemon says was granted, and nothing in a guest’s window', async () => {
    const other = { ...reader, permissions: [{ key: 'p:terminals.open', tone: 'run', text: [] }] } as unknown as PluginInfo
    expect(await toldTabs({ plugins: [other] })).toEqual([])
    cleanup()
    expect(await toldTabs({ plugins: [{ ...reader, id: 'dev.x.another' as PluginInfo['id'] }] })).toEqual([])
    cleanup()
    expect(await toldTabs({ plugins: [reader], guest: true })).toEqual([])
  })

  it('nothing for a page of a version without the right, though the window still lists the one before it', async () => {
    expect(await toldTabs({ plugins: [reader], page: false })).toEqual([])
  })

  it('no terminal of another project, nor of none', async () => {
    expect(await toldTabs({ plugins: [reader], view: { project: 'p2' } })).toEqual([null])
    expect(toldTab(1, { ...view(5), project: undefined } as unknown as ViewInfo, reader, undefined, false)).toBeNull()
    expect(toldTab(1, view(5), reader, 'p1', false)).toBe(1)
  })

  it('the page gets the terminal font as a family list with fallbacks, even for a guest who has no settings', async () => {
    inWindow(both, { views: [view(5)], guest: true, answer: (m) => (m === 'view.attach' ? ATTACH : {}) })
    await act(async () => {})
    const port = await pagePort(document.querySelector<HTMLIFrameElement>('.vframe[data-placement="5"] iframe')!, 'n1')
    const got = heard(port)
    await act(async () => {
      for (let i = 0; i < 10 && !got.some((x) => x.t === 'init'); i++) await new Promise((r) => setTimeout(r, 0))
    })
    const init = got.find((x) => x.t === 'init') as { theme: { mono: { family: string } } } | undefined
    // A bare name the computer lacks would leave the page with a serif font.
    expect(init?.theme.mono.family).toMatch(/^"JetBrains Mono", .*Menlo.*monospace/)
    port.close()
  })

  it('a view leaf before its ViewInfo (a guest’s closure grew): loading, no attach, no error; filled in when it comes', async () => {
    const r = inWindow(both, { views: [], guest: true, answer: (m) => (m === 'view.attach' ? ATTACH : {}) })
    await act(async () => {})
    expect(attaches(r.calls)).toBe(0)
    expect(document.querySelector('.vframe[data-placement="5"] [data-view-state="loading"]')).not.toBeNull()
    expect(screen.queryByText(/could not open/)).toBeNull()
    // The view's view.changed arrives a moment after the layout.
    r.update((m) => ({ ...m, views: { ...m.views, 5: view(5) } }))
    await act(async () => {})
    expect(attaches(r.calls)).toBe(1)
    expect(document.querySelector('.vframe[data-placement="5"] iframe')).not.toBeNull()
  })

  it('an attach the daemon refuses says why, and Try again attaches again', async () => {
    let refuse = true
    const { calls } = inWindow(both, {
      views: [view(5)],
      answer: (m) => {
        if (m !== 'view.attach') return {}
        if (refuse) throw Object.assign(new Error('refused'), { code: 'refused', reason: 'the plugin is off in this project' })
        return ATTACH
      },
    })
    await act(async () => {})
    expect(screen.getByText('Reviewer could not open this view')).toBeTruthy()
    refuse = false
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })))
    expect(attaches(calls)).toBe(2)
    expect(document.querySelector('.vframe[data-placement="5"] iframe')).not.toBeNull()
  })
})

describe('the theme a page is given', () => {
  const hearth = (data as { themes: Record<string, { light: Record<string, string>; dark: Record<string, string> }> }).themes.hearth!
  const mono = { family: 'JetBrains Mono', size: 13 }
  it('is the theme’s own colours for the scheme shown, each under its plain name (the page adds --al-)', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const t = pageTheme({ theme: 'hearth', scheme }, mono)
      expect(t.scheme).toBe(scheme)
      expect(t.colors.bg).toBe(hearth[scheme].bg)
      expect(t.colors.fg).toBe(hearth[scheme].fg)
      for (const [k, v] of Object.entries(t.colors)) {
        expect(k).toMatch(/^[a-z][a-z0-9-]*$/)
        expect(v).not.toContain('light-dark(')
      }
    }
  })
})

describe('a view’s Send to button', () => {
  const split: SplitSend = { targets: [{ terminal: 1, title: 'webhooks', mark: 'C', status: 'waiting' }], kinds: [], press: async () => {}, pick: () => {}, last: () => null, sentTo: () => {}, openTab: () => Promise.reject(new Error('no tab')) }
  const ui = (
    <SendSplit.Provider value={split}>
      <ViewHost placement={5} />
    </SendSplit.Provider>
  )
  it('is in the header when the view has a default', () => {
    inWindow(ui, { views: [view(5, { sendTo: { terminal: 1 } })] })
    expect(screen.getByRole('button', { name: 'Choose where to send' })).toBeTruthy()
  })
  it('is not there without a default', () => {
    inWindow(ui, { views: [view(5)] })
    expect(screen.queryByRole('button', { name: 'Choose where to send' })).toBeNull()
  })
  it('is never in a guest’s window', () => {
    inWindow(ui, { views: [view(5, { sendTo: { terminal: 1 } })], guest: true })
    expect(screen.queryByRole('button', { name: 'Choose where to send' })).toBeNull()
  })
})
