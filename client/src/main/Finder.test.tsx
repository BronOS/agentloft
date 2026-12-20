import type { TabAgent } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { tab } from '../../test/app.tsx'
import { findTabs, FinderRow } from './dialogs.tsx'

const project = { id: 'p1', name: 'harbor', color: 'blue' as const, open: true, folder: null }
const agent: TabAgent = { agent: 'codex', label: 'Codex', mark: 'X', model: 'gpt-6.2-sol', status: 'needsYou', isolated: false, queued: 0, freshOffer: false }
const hits = [{ project, tab: tab(1, 'webhook retries', { kind: 'agent', agent }) }, { project, tab: tab(2, 'zsh') }]

describe('the finder', () => {
  it('finds an agent’s tab by its model or its agent', () => {
    expect(findTabs(hits, 'sol').map((h) => h.tab.title)).toEqual(['webhook retries'])
    expect(findTabs(hits, 'codex').map((h) => h.tab.title)).toEqual(['webhook retries'])
  })

  it('a row shows the tab’s status and its agent’s mark, as the tab row does', () => {
    const { container } = render(<FinderRow hit={hits[0]!} />)
    expect(container.querySelector('.al-am')?.textContent).toBe('X')
    expect(container.querySelector('.al-st')).toBeTruthy()
    expect(container.textContent).toContain('gpt-6.2-sol')
  })
})
