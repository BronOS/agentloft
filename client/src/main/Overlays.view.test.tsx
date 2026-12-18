import type { Layout, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { HereContext, WinContext, type Win } from '../context.ts'
import { setWhere } from '../keys.ts'
import type { Actions } from './actions.ts'
import { Overlays, showFromMark } from './Overlays.tsx'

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
    views: new Map([[7, pad]]),
    view: { selected: null, shown: {}, focused: null, onChange: () => () => {}, show: () => {}, showView: () => {} },
    guest: false,
    panels: { left: false, bottom: false, right: false },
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
