import type { TabAgent } from '@agentloft/sdk/protocol.gen.ts'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { tab } from '../../test/app.tsx'
import { TabMarks } from './TabMarks.tsx'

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
})
