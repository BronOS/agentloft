import type { Layout, TabInfo, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { HereContext, WinContext, type Win } from '../context.ts'
import { setWhere } from '../keys.ts'
import { focus } from '../terminal/focus.ts'
import type { Actions } from './actions.ts'
import { Overlays, showFromMark, showView } from './Overlays.tsx'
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

/** A window with these overlays, all of them hidden. */
function winWith(layout: Layout, closed: number[] = []): Win {
  return {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout,
    tabs: new Map(),
    rooms: new Map(),
    files: new Map(),
    news: new Set(),
    views: new Map([pad, { ...pad, placement: 8, title: 'Pad 8' }].map((v) => [v.placement, v])),
    view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
    guest: false,
    panels: NO_PANEL_STATE,
    panelStore: null,
    actions: { closeView: (p: number) => void closed.push(p) } as unknown as Actions,
    ask: () => {},
    notice: () => {},
  } as unknown as Win
}

/** The overlays with Pad on top, shown; what the window was asked to close. */
async function padOnTop(): Promise<{ dialog: HTMLDialogElement; closed: number[] }> {
  const closed: number[] = []
  renderInApp(
    <WinContext.Provider value={winWith(LAYOUT, closed)}>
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

const over = (...ids: number[]): Layout => ({ ...LAYOUT, overlays: ids.map((placement) => ({ placement, opener: { kind: 'plugin', plugin: 'dev.x.pad' } })) })
const dialog = () => document.querySelector<HTMLDialogElement>('dialog.ovl')!
/** What the window shows: the top overlay by its title's id, or nothing. */
const seen = () => (dialog().hasAttribute('open') ? `${dialog().getAttribute('aria-labelledby')}${dialog().hasAttribute('data-nokeys') ? ' without the keys' : ''}` : 'hidden')

/** The daemon's order of the two views, changed. */
let order: (...ids: number[]) => Promise<void>
/** Several orders one after the other, which the window draws once, as the last. */
let orders: (...all: number[][]) => Promise<void>

let draws: (l: Layout) => void

function Window() {
  const [layout, setLayout] = useState(over(7, 8))
  useEffect(() => {
    draws = setLayout
    order = async (...ids) => act(async () => setLayout(over(...ids)))
  }, [])
  return (
    <WinContext.Provider value={winWith(layout)}>
      <Overlays />
    </WinContext.Provider>
  )
}

const draw = async () => {
  const { model, change } = renderInApp(
    <HereContext.Provider value={{ tab: null, fresh: null, pick: () => {} }}>
      <Window />
    </HereContext.Provider>,
    { views: [pad, { ...pad, placement: 8, title: 'Pad 8' }] },
  )
  orders = async (...all) =>
    act(async () => {
      for (const ids of all) {
        const layout = over(...ids)
        change({ ...model, layouts: { p1: { rev: 1, layout } } })
        draws(layout)
      }
    })
  await act(async () => {})
  expect(seen()).toBe('hidden')
}

describe('a view that is under another overlay, for the person’s click', () => {
  it('is shown with the keys once the daemon has it on top, whether the window hears that before or after', async () => {
    await draw()
    await act(async () => showView(7, true))
    expect(seen(), 'not the one that is on top still').toBe('hidden')
    await order(8, 7)
    expect(seen()).toBe('ovl--7-t')
    cleanup()
    await draw()
    await order(8, 7)
    expect(seen()).toBe('hidden')
    await act(async () => showView(7, true))
    expect(seen()).toBe('ovl--7-t')
  })

  it('one click is good for one time: a plugin that raises it later by itself takes no keys', async () => {
    await draw()
    await act(async () => showView(7, true))
    await order(8, 7)
    await order(7, 8)
    expect(seen()).toBe('ovl--8-t without the keys')
    await order(8, 7)
    expect(seen()).toBe('ovl--7-t without the keys')
  })

  it('so it is where another one went over it before the window drew it', async () => {
    await draw()
    await act(async () => showView(7, true))
    await orders([8, 7], [7, 8])
    expect(seen(), 'the other one is on top').toBe('hidden')
    await orders([8, 7])
    expect(seen(), 'raised later by itself').toBe('hidden')
    // The next click waits for a raise of its own, not for the one before it.
    await orders([7, 8])
    await act(async () => showView(7, true))
    await orders([8, 7])
    expect(seen()).toBe('ovl--7-t')
  })

  it('without a click nothing is waited for', async () => {
    await draw()
    await act(async () => showView(7, false))
    await order(8, 7)
    expect(seen()).toBe('hidden')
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
