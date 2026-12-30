import type { TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { Layout } from '@agentloft/sdk/protocol.gen.ts'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { WinContext, type Win } from '../context.ts'
import type { Actions } from './actions.ts'
import { Frame } from './Frame.tsx'
import { NO_PANEL_STATE } from './panelStore.ts'
import { PluginNotices } from '../plugins/notices.tsx'

afterEach(cleanup)

const tab = (terminal: number, over: Partial<TabInfo> = {}): TabInfo => ({
  terminal,
  project: 'p1',
  title: `t${terminal}`,
  kind: 'command',
  argv: null,
  run: 1,
  state: { kind: 'running' },
  ...over,
})

const EMPTY: Layout = { main: [], left: [], right: [], bottom: [], overlays: [], slots: [] }

/** A window around the frame: its tabs, and the calls its buttons make. */
function inWindow(node: React.ReactNode, tabs: TabInfo[]) {
  const calls: string[] = []
  const actions = {
    close: (ts: number[]) => void calls.push(`close ${ts.join(',')}`),
    press: (t: number, b: string) => void calls.push(`press ${t} ${b}`),
  } as Partial<Actions> as Actions
  const win: Win = {
    project: { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: null },
    layout: EMPTY,
    tabs: new Map(tabs.map((t) => [t.terminal, t])),
    views: new Map(),
    pages: new Map(),
    rooms: new Map(),
    files: new Map(),
    news: new Set(),
    view: { selected: null, shown: {}, focused: null, shownTab: null, onChange: () => () => {}, show: () => {}, showView: () => {}, showPage: () => {}, showRoom: () => {}, showFile: () => {} },
    guest: false,
    panels: NO_PANEL_STATE,
    panelStore: null,
    actions,
    ask: () => {},
    notice: () => {},
    notices: new PluginNotices(),
  }
  render(<WinContext.Provider value={win}>{node}</WinContext.Provider>)
  return calls
}

describe('Frame', () => {
  it('an opener cannot dress up as agentloft', () => {
    const dressed = tab(5, {
      title: '<b>agentloft</b> needs your password',
      frame: {
        title: '<b>agentloft</b> needs your password',
        buttons: [
          { id: 'ok', label: '<img src=x onerror=alert(1)> Allow' },
          { id: 'no', label: 'Deny', icon: 'trash' },
        ],
        by: { kind: 'shell' },
      },
    })
    const calls = inWindow(<Frame tab={dressed} />, [dressed])
    const header = screen.getByRole('group', { name: /needs your password/ })
    // Text, never markup.
    expect(header.querySelector('b, img')).toBeNull()
    expect(within(header).getByText('<b>agentloft</b> needs your password')).toBeTruthy()
    const allow = within(header).getByRole('button', { name: '<img src=x onerror=alert(1)> Allow' })
    // Never the look of agentloft's own main or dangerous action.
    for (const b of within(header).getAllByRole('button')) {
      expect(b.className).not.toMatch(/al-primary|al-danger/)
    }
    // The app's own close comes last, whatever the opener added.
    const buttons = within(header).getAllByRole('button')
    expect(buttons.at(-1)?.getAttribute('aria-label')).toBe('Close <b>agentloft</b> needs your password (ends it)')
    fireEvent.click(allow)
    fireEvent.click(buttons.at(-1)!)
    expect(calls).toEqual(['press 5 ok', 'close 5'])
  })

  it('an agent’s pane header shows its model after the title', () => {
    const agent = { agent: 'claude', label: 'Claude Code', mark: 'C', status: 'busy', model: 'Opus 5.5', isolated: false, queued: 0, freshOffer: false } as const
    const t = tab(2, { title: 'webhook retries', agent })
    inWindow(<Frame tab={t} />, [t])
    const head = screen.getByRole('group', { name: 'webhook retries' }).querySelector('.fh')!
    expect(head.querySelector('.t + .meta')?.textContent).toBe('Opus 5.5')
  })

  it('the header names the agent', () => {
    const agent = { agent: 'claude', label: 'claude', mark: 'C', status: 'busy', isolated: false, queued: 0, freshOffer: false } as const
    const claude = tab(2, { title: 'Lead', agent })
    const plain = tab(3, { title: 'helper.sh' })
    const byClaude = tab(7, { title: 'auth refactor', frame: { buttons: [], by: { kind: 'agent', terminal: 2 } } })
    const byScript = tab(8, { title: 'diff', frame: { buttons: [], by: { kind: 'agent', terminal: 3 } } })
    const byPerson = tab(9, { title: 'notes', frame: { title: 'notes', buttons: [], by: { kind: 'person' } } })
    inWindow(
      <>
        <Frame tab={byClaude} />
        <Frame tab={byScript} />
        <Frame tab={byPerson} />
      </>,
      [claude, plain, byClaude, byScript, byPerson],
    )
    expect(screen.getByRole('group', { name: /auth refactor/ }).textContent).toContain('from claude')
    expect(screen.getByRole('group', { name: /diff/ }).textContent).toContain('from helper.sh')
    expect(screen.getByRole('group', { name: /notes/ }).textContent).not.toContain('from')
  })

  it('draws its program under the header, and a note beside the title', () => {
    const t = tab(4, { title: 'logs' })
    inWindow(
      <Frame tab={t} note="click to type">
        <p>the program</p>
      </Frame>,
      [t],
    )
    expect(screen.getByRole('group', { name: /logs/ }).textContent).toContain('click to type')
    expect(screen.getByText('the program')).toBeTruthy()
  })
})
