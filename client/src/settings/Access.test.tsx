import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { Access } from './Access.tsx'
import { NewClients } from './NewClients.tsx'

afterEach(cleanup)

const access = {
  devices: [
    { id: 'local', name: 'This computer', trusted: true, online: true, announced: false, lastSeen: null, pairedAt: '2026-12-01T10:00:00Z' },
    { id: 'd1', name: 'Chrome on Mac', trusted: false, online: true, announced: false, lastSeen: null, pairedAt: '2026-12-10T12:00:00Z' },
    { id: 'd2', name: 'Safari on iPhone', trusted: false, online: false, announced: false, lastSeen: '2026-12-14T18:00:00Z' },
  ],
  guests: [],
  invites: [],
}

const network = {
  installId: '0'.repeat(32),
  computer: 'studio',
  settings: { listen: '127.0.0.1', port: 7433, allow: '', publicUrl: '' },
  state: { kind: 'listening' },
  addresses: [],
  links: 'http://localhost:7433',
  portFixed: false,
}

const row = (name: string) => screen.getByText(name).closest('.dev-row') as HTMLElement

describe('Clients', () => {
  it('the daemon’s own computer cannot be removed; every other client can, this browser too', async () => {
    const { calls } = renderInApp(<Access from={null} />, { access, live: true, answer: (m) => (m === 'network.get' ? network : {}) })
    await act(async () => {})
    // A browser may be anywhere: the computer is called by its name.
    expect(within(row('studio itself')).queryByRole('button')).toBeNull()
    expect(within(row('studio itself')).getByText('Always allowed')).toBeTruthy()
    const names = screen.getAllByRole('button', { name: /^Remove/ }).map((b) => b.getAttribute('aria-label'))
    expect(names).toEqual(['Remove Chrome on Mac, this browser', 'Remove Safari on iPhone'])
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove Safari on iPhone' })))
    expect(calls).toContainEqual({ method: 'access.removeDevice', params: { device: 'd2' } })
  })

  it('each says when it was seen and the day it was allowed, as this browser counts days', () => {
    renderInApp(<Access from={null} />, { access })
    const day = new Date('2026-12-10T12:00:00Z').toLocaleDateString('en-CA')
    expect(row('Chrome on Mac').textContent).toContain(`this browser · allowed ${day}`)
    expect(row('Safari on iPhone').textContent).toContain('last seen')
    expect(row('Safari on iPhone').textContent).not.toContain('allowed')
  })

  it('a browser may not make a link: it says what to run on the daemon’s computer', async () => {
    const { calls } = renderInApp(<Access from={null} />, { access, live: true, answer: (m) => (m === 'network.get' ? network : {}) })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Allow a client…' })))
    const dialog = screen.getByRole('dialog', { name: 'Allow a client' })
    expect(within(dialog).getByText('aloft link')).toBeTruthy()
    expect(within(dialog).getByText(/a terminal on studio/)).toBeTruthy()
    expect(calls.filter((c) => c.method === 'access.pairLink')).toEqual([])
  })

  it('the daemon’s own computer makes the link, with its QR code, and says when it opens only there', async () => {
    const made = { link: 'http://localhost:7433/open#secret', qr: ['101', '010', '111'], expiresAt: '2026-12-24T12:15:00Z' }
    const { calls, update } = renderInApp(<Access from={null} />, { access, live: true, answer: (m) => (m === 'network.get' ? network : m === 'access.pairLink' ? made : {}) })
    update((m) => ({ ...m, me: { kind: 'owner', device: 'local', trusted: true } }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Allow a client…' })))
    expect(calls).toContainEqual({ method: 'access.pairLink', params: { client: true } })
    const dialog = screen.getByRole('dialog', { name: 'Allow a client' })
    expect((within(dialog).getByLabelText('Link') as HTMLInputElement).value).toBe(made.link)
    // Six dark squares, each inside the light edge of four.
    const path = within(dialog).getByRole('img', { name: 'QR code of the link' }).querySelector('path')!.getAttribute('d')!
    expect(path.match(/M/g)).toHaveLength(6)
    expect(path.startsWith('M4 4h1v1h-1z')).toBe(true)
    expect(within(dialog).getByText('This link works on studio only')).toBeTruthy()
    // Closing forgets it.
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Done' })))
    expect(screen.queryByLabelText('Link')).toBeNull()
  })
})

describe('A new client', () => {
  const fresh = { ...access, devices: access.devices.map((d) => ({ ...d, announced: d.id !== 'local' })) }

  it('is announced in every window but its own, until seen or removed', async () => {
    const { calls } = renderInApp(<NewClients />, { access: fresh })
    // This window is d1's: it is not told about itself.
    expect(screen.getAllByText(/^New client:/).map((e) => e.textContent)).toEqual(['New client: Safari on iPhone'])
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'It’s me' })))
    expect(calls).toContainEqual({ method: 'access.deviceSeen', params: { device: 'd2' } })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Remove' })))
    expect(calls).toContainEqual({ method: 'access.removeDevice', params: { device: 'd2' } })
  })

  it('nothing is shown when there is none', () => {
    renderInApp(<NewClients />, { access })
    expect(screen.queryByRole('region', { name: 'New clients' })).toBeNull()
  })
})

describe('Guests', () => {
  it('a closed project with a pending invite is listed, and the invite can be revoked', async () => {
    const projects = [
      { id: 'p1', name: 'harbor', color: 'blue' as const, open: true, folder: '/tmp/harbor' },
      { id: 'p2', name: 'tidepool', color: 'green' as const, open: false, folder: '/tmp/tidepool' },
    ]
    const invites = [{ id: 'i1', project: 'p2', name: 'Dana', scope: 'all' as const, tabs: [], expiresAt: '2026-12-20T10:00:00Z' }]
    const { calls } = renderInApp(<Access from={null} />, { projects, access: { ...access, invites } })
    expect(screen.getByText('Guests of tidepool')).toBeTruthy()
    await act(async () => fireEvent.click(within(row('Link for Dana')).getByRole('button', { name: 'Revoke the link for Dana' })))
    expect(calls).toContainEqual({ method: 'access.revokeInvite', params: { invite: 'i1' } })
  })
})

