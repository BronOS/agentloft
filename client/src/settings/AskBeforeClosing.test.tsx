import type { ProjectInfo, Settings } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { Appearance } from './pages.tsx'

afterEach(cleanup)

const harbor: ProjectInfo = { id: 'p1', name: 'harbor', color: 'blue', open: true, folder: '/code/harbor' }
const docs: ProjectInfo = { id: 'p2', name: 'docs', color: 'green', open: true, folder: '/code/docs', askBeforeClose: 'never' }
const settings = { askBeforeClose: 'whenRunning' } as Settings

const group = () => screen.getByRole('region', { name: 'Closing tabs' })
const ask = (name: string) => within(group()).getByRole('combobox', { name: `In ${name}` }) as HTMLSelectElement
const all = () => within(group()).getByRole('combobox', { name: 'Ask before closing a tab' }) as HTMLSelectElement

describe('a project’s own “Ask before closing a tab”', () => {
  it('shows each project’s value, the setting’s for one that has none', { timeout: 2000 }, () => {
    renderInApp(<Appearance />, { projects: [harbor, docs], settings })
    expect([...ask('harbor').options].map((o) => [o.value, o.textContent])).toEqual([
      ['global', 'As above'],
      ['never', 'Never'],
      ['whenRunning', 'When it’s running something'],
      ['always', 'Always'],
    ])
    expect(ask('harbor').value).toBe('global')
    expect(ask('docs').value).toBe('never')
  })

  it('sets it, and sets it back to the setting', { timeout: 2000 }, async () => {
    const { calls } = renderInApp(<Appearance />, { projects: [harbor, docs], settings })
    await act(async () => fireEvent.change(ask('docs'), { target: { value: 'global' } }))
    expect(calls).toContainEqual({ method: 'project.update', params: { project: 'p2', askBeforeClose: 'global' } })
    await act(async () => fireEvent.change(ask('harbor'), { target: { value: 'always' } }))
    expect(calls).toContainEqual({ method: 'project.update', params: { project: 'p1', askBeforeClose: 'always' } })
  })
})

describe('“Ask before closing a tab”', () => {
  it('offers three choices, shows the saved one, and sends the one picked', { timeout: 2000 }, async () => {
    const { calls } = renderInApp(<Appearance />, { projects: [harbor], settings })
    expect([...all().options].map((o) => [o.value, o.textContent])).toEqual([
      ['never', 'Never'],
      ['whenRunning', 'When it’s running something'],
      ['always', 'Always'],
    ])
    expect(all().value).toBe('whenRunning')
    await act(async () => fireEvent.change(all(), { target: { value: 'always' } }))
    expect(calls).toContainEqual({ method: 'settings.set', params: { key: 'askBeforeClose', value: 'always' } })
  })
})
