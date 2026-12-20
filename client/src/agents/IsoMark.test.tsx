import type { TabAgent } from '@agentloft/sdk/protocol.gen.ts'
import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import { IsoChip, IsoShield } from './IsoMark.tsx'

afterEach(cleanup)
const agent = (isolated: boolean): TabAgent => ({ agent: 'claude', label: 'Claude Code', mark: 'C', status: 'waiting', isolated, queued: 0, freshOffer: false })

describe('the isolated mark', () => {
  it('the owner sees a chip saying why, and a shield on the tab', () => {
    const t = tab(4, 'review', { kind: 'agent', agent: agent(true) })
    renderInApp(
      <>
        <IsoChip tab={t} />
        <IsoShield tab={t} />
      </>,
    )
    const chip = screen.getByText('isolated')
    expect(chip.closest('[title]')?.getAttribute('title')).toBe(
      'It started from work a guest began, so it runs in Claude Code’s isolated mode, without your skills. It stays isolated, also after a restart.',
    )
    expect(screen.getByRole('img', { name: 'isolated' })).toBeTruthy()
  })

  it('nothing for an agent that is not isolated', () => {
    const { container } = renderInApp(<IsoChip tab={tab(4, 'review', { kind: 'agent', agent: agent(false) })} />)
    expect(container.textContent).toBe('')
  })

  it('a guest’s window shows neither', () => {
    const t = tab(4, 'review', { kind: 'agent', agent: agent(true) })
    const { container } = renderInApp(
      <>
        <IsoChip tab={t} />
        <IsoShield tab={t} />
      </>,
      { guest: true },
    )
    expect(container.textContent).toBe('')
    expect(screen.queryByRole('img')).toBeNull()
  })
})
