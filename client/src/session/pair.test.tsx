import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { memoryStorage } from '../../test/daemon-stub.ts'
import { LinkFailed, redeemLink } from './pair.tsx'
import { CREDENTIAL_KEY } from './store.ts'

afterEach(cleanup)

const SECRET = 'k2Qm8xT4vB7nP1aZ9cL3dF6hJ0sW5eRy'

function page(hash: string) {
  const order: string[] = []
  const here = { hash, pathname: '/open' }
  const history = {
    replaceState: vi.fn((_s: unknown, _t: string, url?: string | URL | null) => {
      order.push(`replace ${String(url)}`)
      here.hash = ''
    }),
  }
  return { here, history, order }
}

function reply(status: number, body: unknown, order: string[], seen: { body?: unknown; url?: string } = {}) {
  return vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    order.push('fetch')
    seen.url = String(url)
    seen.body = JSON.parse(String(init?.body))
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
}

describe('redeeming a link', () => {
  it('strips the fragment from the address bar before the POST, and posts the secret in the body only', async () => {
    const { here, history, order } = page(`#${SECRET}`)
    const seen: { body?: unknown; url?: string } = {}
    const keys = memoryStorage()
    const r = await redeemLink('pair', { here, history, keys, fetchFn: reply(200, { credential: 'cred-1' }, order, seen) })
    expect(r).toEqual({ ok: true, credential: 'cred-1' })
    expect(order).toEqual(['replace /open', 'fetch', 'replace /'])
    expect(seen.url).toBe('/auth/redeem')
    expect(seen.body).toEqual({ kind: 'pair', secret: SECRET })
    expect(keys.getItem(CREDENTIAL_KEY.owner)).toBe('cred-1')
    expect(keys.getItem(CREDENTIAL_KEY.guest)).toBeNull()
  })

  it('an invite keeps the guest key and lands on the guest view', async () => {
    const { here, history, order } = page(`#${SECRET}`)
    here.pathname = '/join'
    const keys = memoryStorage()
    keys.setItem(CREDENTIAL_KEY.owner, 'owner-stays')
    const r = await redeemLink('invite', { here, history, keys, fetchFn: reply(200, { credential: 'g1' }, order) })
    expect(r.ok).toBe(true)
    expect(order).toEqual(['replace /join', 'fetch', 'replace /guest'])
    expect(keys.getItem(CREDENTIAL_KEY.guest)).toBe('g1')
    expect(keys.getItem(CREDENTIAL_KEY.owner)).toBe('owner-stays')
  })

  it('a malformed fragment is stripped and never sent', async () => {
    const { here, history, order } = page('#<script>')
    const fetchFn = reply(200, { credential: 'x' }, order)
    const r = await redeemLink('pair', { here, history, keys: memoryStorage(), fetchFn })
    expect(r).toEqual({ ok: false, reason: 'missing' })
    expect(order).toEqual(['replace /open'])
  })

  it('a refusal keeps no key; unknown, used and expired are one 404 with no body', async () => {
    for (const [status, reason] of [[404, 'spent'], [429, 'limited'], [403, 'refused'], [400, 'refused']] as const) {
      const { here, history, order } = page(`#${SECRET}`)
      const keys = memoryStorage()
      const fetchFn = vi.fn(async () => {
        order.push('fetch')
        return new Response(null, { status })
      }) as unknown as typeof fetch
      const r = await redeemLink('pair', { here, history, keys, fetchFn })
      expect(r).toEqual({ ok: false, reason })
      expect(keys.length).toBe(0)
      expect(order).toEqual(['replace /open', 'fetch'])
    }
  })

  it('a spent link says so, for a sign-in link and an invite', () => {
    render(<LinkFailed kind="pair" reason="spent" />)
    expect(screen.getByText('This sign-in link has expired or was already used')).toBeTruthy()
    expect(screen.getByText('$ aloft open')).toBeTruthy()
    cleanup()
    render(<LinkFailed kind="invite" reason="spent" />)
    expect(screen.getByText('This invite has expired or was already used')).toBeTruthy()
    expect(screen.queryByText('$ aloft open')).toBeNull()
  })
})
