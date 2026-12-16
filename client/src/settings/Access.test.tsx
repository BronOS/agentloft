import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { Access } from './Access.tsx'

afterEach(cleanup)

const access = {
  devices: [
    { id: 'local', name: 'Studio Mac', trusted: true, online: true, lastSeen: null },
    { id: 'd1', name: 'Chrome', trusted: false, online: true, lastSeen: null },
    { id: 'd2', name: 'Laptop', trusted: false, online: false, lastSeen: '2026-12-14T18:00:00Z' },
    { id: 'd3', name: 'agentloft app', trusted: true, online: false, lastSeen: null },
  ],
  guests: [],
  invites: [],
}

const row = (name: string) => screen.getByText(name).closest('.dev-row') as HTMLElement

describe('Devices', () => {
  it('this Mac cannot be removed; this browser signs out; others are removed', async () => {
    const { calls } = renderInApp(<Access />, { access })
    expect(within(row('Studio Mac')).queryByRole('button')).toBeNull()
    expect(within(row('Chrome')).getByRole('button').textContent).toBe('Sign out')
    await act(async () => fireEvent.click(within(row('Laptop')).getByRole('button', { name: 'Remove' })))
    expect(calls).toContainEqual({ method: 'access.removeDevice', params: { device: 'd2' } })
    // Trusted is not the same as this Mac: another trusted device can be removed.
    expect(within(row('agentloft app')).getByRole('button', { name: 'Remove' })).toBeTruthy()
  })

  it('this Mac says where agentloft runs, not when it was seen', () => {
    renderInApp(<Access />, { access })
    expect(within(row('Studio Mac')).getByText('where agentloft runs')).toBeTruthy()
    expect(within(row('Studio Mac')).queryByText(/^seen /)).toBeNull()
    expect(within(row('Chrome')).getByText('this browser')).toBeTruthy()
  })
})
