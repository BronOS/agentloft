import { CLOSE_ACCESS_REMOVED } from '@agentloft/sdk/protocol.gen.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryStorage, snapshot, StubSocket } from '../../test/daemon-stub.ts'
import { parseRoute, roleOf, routePath, startRoute } from './routes.ts'
import { RELOADED_FLAG, Session } from './session.ts'
import { CREDENTIAL_KEY, type Role } from './store.ts'

beforeEach(() => {
  StubSocket.opened = []
  StubSocket.hello = null
  vi.stubGlobal('WebSocket', StubSocket)
})
afterEach(() => vi.unstubAllGlobals())

const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 2000 })

function session(role: Role, keys = memoryStorage(), flags = memoryStorage()) {
  const reload = vi.fn()
  const s = new Session({ url: 'ws://localhost:7433/ws', role, keys, flags, reload })
  return { s, keys, flags, reload }
}

function answerSync(socket: StubSocket) {
  socket.serve((r) => (r.method === 'state.sync' ? { type: 'response', id: r.id, result: snapshot() } : undefined))
}

describe('routes and roles', () => {
  it('each route reads only its role’s key', () => {
    expect(roleOf(parseRoute('/guest'))).toBe('guest')
    expect(roleOf(parseRoute('/guest/t/3'))).toBe('guest')
    for (const p of ['/', '/p/abc', '/p/abc/t/4', '/settings', '/settings/appearance', '/nonsense'])
      expect(roleOf(parseRoute(p))).toBe('owner')
    expect(roleOf(parseRoute('/open'))).toBeNull()
    expect(roleOf(parseRoute('/join'))).toBeNull()
  })

  it('round-trips paths, and ignores a terminal id that is not a u32', () => {
    for (const p of ['/', '/p/a%20b', '/p/x/t/12', '/settings/devices', '/guest', '/guest/t/9'])
      expect(routePath(parseRoute(p))).toBe(p)
    expect(parseRoute('/p/x/t/0')).toEqual({ page: 'main', project: 'x' })
  })

  it('a plugin view’s tab has an address, as a terminal’s does', () => {
    for (const p of ['/p/x/v/4', '/guest/v/7', '/p/x/f/4', '/guest/f/7']) expect(routePath(parseRoute(p))).toBe(p)
    expect(parseRoute('/p/x/v/4')).toEqual({ page: 'main', project: 'x', view: 4 })
    expect(parseRoute('/guest/v/7')).toEqual({ page: 'guest', view: 7 })
    expect(parseRoute('/p/x/v/0')).toEqual({ page: 'main', project: 'x' })
    expect(parseRoute('/guest/w/7')).toEqual({ page: 'guest', web: 7 })
    expect(parseRoute('/p/x/w/3')).toEqual({ page: 'main', project: 'x', web: 3 })
    expect(routePath({ page: 'main', project: 'x', web: 3 })).toBe('/p/x/w/3')
    expect(parseRoute('/guest/x/7')).toEqual({ page: 'guest' })
  })

  it('a settings route keeps one page inside its section: Discover, or a plugin’s page', () => {
    for (const p of ['/settings/plugins', '/settings/plugins/discover', '/settings/plugin/reviewer', '/settings/plugin/a%2Fb'])
      expect(routePath(parseRoute(p))).toBe(p)
    expect(parseRoute('/settings/plugin/reviewer')).toEqual({ page: 'settings', section: 'plugin', sub: 'reviewer' })
    expect(parseRoute('/settings/plugins/discover/more')).toEqual({ page: 'settings', section: 'plugins', sub: 'discover' })
    expect(parseRoute('/p/x/t/99999999999')).toEqual({ page: 'main', project: 'x' })
  })

  it('/ with only a guest key is the guest view; with an owner key it stays the owner’s', () => {
    const s = memoryStorage()
    expect(startRoute('/', s)).toEqual({ page: 'main' })
    s.setItem(CREDENTIAL_KEY.guest, 'g')
    expect(startRoute('/', s)).toEqual({ page: 'guest' })
    s.setItem(CREDENTIAL_KEY.owner, 'o')
    expect(startRoute('/', s)).toEqual({ page: 'main' })
    expect(startRoute('/settings', memoryStorage())).toEqual({ page: 'settings' })
  })

  it('a guest session sends only the guest key, an owner session only the owner key', async () => {
    const keys = memoryStorage()
    keys.setItem(CREDENTIAL_KEY.owner, 'owner-cred')
    keys.setItem(CREDENTIAL_KEY.guest, 'guest-cred')
    const g = session('guest', keys)
    g.s.start()
    await until(() => StubSocket.opened[0]?.hello !== null && StubSocket.opened[0] !== undefined)
    expect(StubSocket.opened[0]!.hello!.token).toBe('guest-cred')
    g.s.stop()
    const o = session('owner', keys)
    o.s.start()
    await until(() => StubSocket.opened[1]?.hello != null)
    expect(StubSocket.opened[1]!.hello!.token).toBe('owner-cred')
    o.s.stop()
  })

  it('no key: the owner is signed out and a guest’s access has ended, with no connection', () => {
    const o = session('owner')
    o.s.start()
    expect(o.s.view.status).toEqual({ kind: 'signedOut' })
    const g = session('guest')
    g.s.start()
    expect(g.s.view.status).toEqual({ kind: 'ended' })
    expect(StubSocket.opened).toHaveLength(0)
  })

  it('unauthenticated deletes that role’s key, and only that one, and never reconnects', async () => {
    const { s, keys } = session('guest')
    keys.setItem(CREDENTIAL_KEY.guest, 'dead')
    keys.setItem(CREDENTIAL_KEY.owner, 'alive')
    StubSocket.hello = () => ({ type: 'error', id: null, error: { code: 'unauthenticated', message: 'x' } })
    s.start()
    await until(() => s.view.status.kind === 'ended')
    expect(keys.getItem(CREDENTIAL_KEY.guest)).toBeNull()
    expect(keys.getItem(CREDENTIAL_KEY.owner)).toBe('alive')
    await new Promise((r) => setTimeout(r, 700))
    expect(StubSocket.opened).toHaveLength(1)
  })

  it('a close with the access-removed code deletes the key and shows the sign-in page, with no reconnect', async () => {
    const { s, keys } = session('owner')
    keys.setItem(CREDENTIAL_KEY.owner, 'cred')
    s.start()
    await until(() => StubSocket.opened.length === 1)
    const socket = StubSocket.opened[0]!
    answerSync(socket)
    await until(() => s.view.status.kind === 'live')
    socket.serverClose(CLOSE_ACCESS_REMOVED, 'removed')
    await until(() => s.view.status.kind === 'signedOut')
    expect(keys.getItem(CREDENTIAL_KEY.owner)).toBeNull()
    await new Promise((r) => setTimeout(r, 700))
    expect(StubSocket.opened).toHaveLength(1)
  })

  it('protocolMismatch keeps the key and reloads once; a second mismatch shows a notice instead', async () => {
    const keys = memoryStorage()
    const flags = memoryStorage()
    keys.setItem(CREDENTIAL_KEY.owner, 'cred')
    StubSocket.hello = () => ({ type: 'error', id: null, error: { code: 'protocolMismatch', message: 'x' } })
    const first = session('owner', keys, flags)
    first.s.start()
    await until(() => first.reload.mock.calls.length === 1)
    expect(keys.getItem(CREDENTIAL_KEY.owner)).toBe('cred')
    expect(flags.getItem(RELOADED_FLAG)).toBe('1')
    // The page after the reload, still mismatched.
    const second = session('owner', keys, flags)
    second.s.start()
    await until(() => second.s.view.status.kind === 'mismatch')
    expect(second.reload).not.toHaveBeenCalled()
    expect(keys.getItem(CREDENTIAL_KEY.owner)).toBe('cred')
  })

  it('a welcome clears the reload flag, so a later update reloads again', async () => {
    const { s, keys, flags } = session('owner')
    keys.setItem(CREDENTIAL_KEY.owner, 'cred')
    flags.setItem(RELOADED_FLAG, '1')
    s.start()
    await until(() => StubSocket.opened.length === 1)
    answerSync(StubSocket.opened[0]!)
    await until(() => s.view.status.kind === 'live')
    expect(flags.getItem(RELOADED_FLAG)).toBeNull()
    s.stop()
  })
})
