import type { TabAgent } from '@agentloft/sdk/protocol.gen.ts'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import { WinContext, type Win } from '../context.ts'
import { openedByWords, TabMarks } from './TabMarks.tsx'

afterEach(cleanup)
const agent: TabAgent = { agent: 'claude', label: 'Claude Code', mark: 'C', status: 'waiting', isolated: false, queued: 0, freshOffer: false }

describe('a tab’s marks', () => {
  it('a shell: its kind mark alone', () => {
    const { container } = render(<TabMarks tab={tab(1, 'zsh')} />)
    expect(container.querySelector('.al-am')!.getAttribute('data-kind')).toBe('shell')
    expect(container.querySelector('.al-st')).toBeNull()
  })

  it('an agent: its status and its agent’s mark', () => {
    const { container } = render(<TabMarks tab={tab(1, 'webhooks', { kind: 'agent', agent })} />)
    expect(container.querySelector('.al-st')!.getAttribute('data-st')).toBe('waiting')
    expect(container.querySelector('.al-st')!.getAttribute('aria-label')).toBe('waiting')
    expect(container.querySelector('.al-am')!.textContent).toBe('C')
  })

  it('an ended command: its status in place of its kind', () => {
    const { container } = render(<TabMarks tab={tab(1, 'make', { kind: 'command', state: { kind: 'exited', code: 0, closed: false } })} />)
    expect(container.querySelector('.al-st')!.getAttribute('data-st')).toBe('exited')
    expect(container.querySelector('.al-am')).toBeNull()
  })

  it('an agent another agent opened: a mark that names the tab it was opened from', () => {
    const lead = tab(4, 'lead', { kind: 'agent', agent })
    const opened = tab(7, 'reviewer', { kind: 'agent', agent: { ...agent, name: 'reviewer', openedBy: 4 } })
    const win = { tabs: new Map([[4, lead], [7, opened]]) } as unknown as Win
    const { container } = render(
      <WinContext.Provider value={win}>
        <TabMarks tab={opened} />
      </WinContext.Provider>,
    )
    const mark = container.querySelector<HTMLElement>('.opened')!
    expect(mark.title).toBe('Opened by the agent in lead')
    // The tab's own tooltip says it for a screen reader; the mark itself is drawn only.
    expect(mark.getAttribute('aria-hidden')).toBe('true')
  })

  it('another project’s tab, as the Finder lists it: its opener named from that project', () => {
    const projects = [
      { id: 'p1', name: 'harbor', color: 'blue' as const, open: true, folder: null },
      { id: 'p2', name: 'tidepool', color: 'green' as const, open: true, folder: null },
    ]
    const lead = tab(4, 'lead', { project: 'p2', kind: 'agent', agent })
    const opened = tab(7, 'reviewer', { project: 'p2', kind: 'agent', agent: { ...agent, openedBy: 4 } })
    // This window shows p1: its own tabs hold neither.
    const win = { tabs: new Map() } as unknown as Win
    const { container } = renderInApp(
      <WinContext.Provider value={win}>
        <TabMarks tab={opened} />
      </WinContext.Provider>,
      { projects, tabs: [lead, opened] },
    )
    expect(container.querySelector<HTMLElement>('.opened')!.title).toBe('Opened by the agent in lead')
  })

  it('no mark on a tab the person opened, nor on one that is not an agent', () => {
    const { container } = render(<TabMarks tab={tab(1, 'webhooks', { kind: 'agent', agent })} />)
    expect(container.querySelector('.opened')).toBeNull()
    cleanup()
    const { container: c2 } = render(<TabMarks tab={tab(2, 'zsh')} />)
    expect(c2.querySelector('.opened')).toBeNull()
  })

  it('the words when the opening tab is gone, or out of this window’s reach', () => {
    const opened = tab(7, 'reviewer', { kind: 'agent', agent: { ...agent, openedBy: 4 } })
    expect(openedByWords(opened, () => undefined)).toBe('Opened by an agent in a tab now closed')
    expect(openedByWords(opened, null)).toBe('Opened by an agent')
    expect(openedByWords(tab(1, 'zsh'), () => undefined)).toBeNull()
  })
})
