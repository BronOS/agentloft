import type { Layout } from '@agentloft/sdk/protocol.gen.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Win } from '../context.ts'
import { currentRoute } from '../router.ts'
import { paneCommands } from './Centre.tsx'

// A tab of the row split three ways: terminal 1, view 5, terminal 2.
const LAYOUT: Layout = {
  main: [{ kind: 'split', id: 's', axis: 'row', children: [{ kind: 'pane', terminal: 1 }, { kind: 'view', placement: 5 }, { kind: 'pane', terminal: 2 }] }],
  left: [],
  right: [],
  bottom: [],
  overlays: [],
  slots: [],
}

const win = (focused: number | null): Win =>
  ({
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: LAYOUT,
    guest: false,
    view: { selected: 's', shown: {}, focused, onChange: () => () => {}, show: () => {}, showView: () => {} },
  }) as unknown as Win

/** The view's page in the layer, as the frame layer draws it. */
function pageOf(placement: number): HTMLIFrameElement {
  const el = document.body.appendChild(document.createElement('div'))
  el.className = 'vframe'
  el.dataset.placement = String(placement)
  const f = el.appendChild(document.createElement('iframe'))
  f.tabIndex = 0
  return f
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame'] })
  history.replaceState(null, '', '/p/p1/t/1')
})
afterEach(() => {
  vi.useRealTimers()
  document.body.replaceChildren()
})

describe('the keys that move between panes, with a view among them', () => {
  it('from a terminal into the view beside: its tab is picked and its page gets the keys', () => {
    const page = pageOf(5)
    paneCommands(win(1)).focusRight?.()
    expect(currentRoute()).toEqual({ page: 'main', project: 'p1', view: 5 })
    vi.runAllTimers()
    expect(document.activeElement).toBe(page)
  })

  it('from the view whose page holds the keys out to the terminal beside it', () => {
    pageOf(5).focus()
    // The window's chosen terminal is none while a view is picked: the page with the keys is where they move from.
    paneCommands(win(null)).focusRight?.()
    expect(currentRoute()).toEqual({ page: 'main', project: 'p1', terminal: 2 })
  })
})
