import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { Access } from './Access.tsx'

afterEach(cleanup)

const access = {
  devices: [
    { id: 'local', name: 'Studio Mac', trusted: true, online: true, lastSeen: null, pairedAt: '2026-12-01T10:00:00Z' },
    { id: 'd1', name: 'Chrome', trusted: false, online: true, lastSeen: null, pairedAt: '2026-12-10T12:00:00Z' },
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
    await act(async () => fireEvent.click(within(row('Laptop')).getByRole('button', { name: 'Remove Laptop' })))
    expect(calls).toContainEqual({ method: 'access.removeDevice', params: { device: 'd2' } })
    // Trusted is not the same as this Mac: another trusted device can be removed.
    expect(within(row('agentloft app')).getByRole('button', { name: 'Remove agentloft app' })).toBeTruthy()
  })

  it("a paired device says the day it was paired, as this browser counts days; this Mac was never paired", () => {
    renderInApp(<Access />, { access })
    const day = new Date('2026-12-10T12:00:00Z').toLocaleDateString('en-CA')
    expect(row('Chrome').textContent).toContain(`this browser · paired ${day}`)
    expect(row('Studio Mac').textContent).not.toContain('paired')
    // A device listed by an older daemon, without the day, shows none.
    expect(row('Laptop').textContent).not.toContain('paired')
  })

  it("every row's button is named by its row for a screen reader", () => {
    renderInApp(<Access />, { access })
    const names = screen.getAllByRole('button', { name: /^(Remove|Sign out)/ }).map((b) => b.getAttribute('aria-label'))
    expect(names).toEqual(['Sign out of this browser', 'Remove Laptop', 'Remove agentloft app'])
  })

  it('this Mac says where agentloft runs, not when it was seen', () => {
    renderInApp(<Access />, { access })
    expect(within(row('Studio Mac')).getByText('where agentloft runs')).toBeTruthy()
    expect(within(row('Studio Mac')).queryByText(/^seen /)).toBeNull()
    expect(within(row('Chrome')).getByText(/^this browser/)).toBeTruthy()
  })
})

describe('Guests', () => {
  it('a closed project with a pending invite is listed, and the invite can be revoked', async () => {
    const projects = [
      { id: 'p1', name: 'harbor', color: 'blue' as const, open: true, folder: '/tmp/harbor' },
      { id: 'p2', name: 'tidepool', color: 'green' as const, open: false, folder: '/tmp/tidepool' },
    ]
    const invites = [{ id: 'i1', project: 'p2', name: 'Dana', scope: 'all' as const, tabs: [], expiresAt: '2026-12-20T10:00:00Z' }]
    const { calls } = renderInApp(<Access />, { projects, access: { ...access, invites } })
    expect(screen.getByText('Guests in tidepool')).toBeTruthy()
    await act(async () => fireEvent.click(within(row('Link for Dana')).getByRole('button', { name: 'Revoke the link for Dana' })))
    expect(calls).toContainEqual({ method: 'access.revokeInvite', params: { invite: 'i1' } })
  })
})

