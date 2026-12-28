import { CLOSE_DAEMON_STOPPED, type FileInfo, type ServerMessage, type TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryStorage, snapshot, StubSocket } from '../../test/daemon-stub.ts'
import { backoffMs, Session } from './session.ts'
import { CREDENTIAL_KEY } from './store.ts'

beforeEach(() => {
  StubSocket.opened = []
  StubSocket.hello = null
  vi.stubGlobal('WebSocket', StubSocket)
})
afterEach(() => vi.unstubAllGlobals())

const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 3000 })

const tab = (terminal: number, title: string): TabInfo => ({
  terminal,
  project: 'p1',
  title,
  kind: 'shell',
  argv: null,
  run: 1,
  state: { kind: 'running' },
})
/** The nth socket answers sync with an empty snapshot and everything else with {}. */
const serve = (n: number) =>
  StubSocket.opened[n]!.serve((r) => ({ type: 'response', id: r.id, result: r.method === 'state.sync' ? snapshot() : {} }))
const event = (seq: number, data: TabInfo): ServerMessage => ({ type: 'event', topic: 'terminal.changed', seq, data })

function start() {
  const keys = memoryStorage()
  keys.setItem(CREDENTIAL_KEY.owner, 'cred')
  const s = new Session({ url: 'ws://x/ws', role: 'owner', keys, flags: memoryStorage(), reload: () => {} })
  s.start()
  return s
}

describe('connect and sync', () => {
  it('stale events dropped: at or below the snapshot’s seq they are already in it', async () => {
    const s = start()
    await until(() => StubSocket.opened.length === 1)
    const socket = StubSocket.opened[0]!
    let syncId = -1
    socket.serve((r) => {
      if (r.method === 'state.sync') syncId = r.id
      return undefined
    })
    await until(() => syncId > 0)
    // Events race the snapshot: seq 1 and 2 are in it (seq 2), seq 3 is not.
    socket.push(event(1, tab(1, 'one (stale)')))
    socket.push(event(2, tab(1, 'two (stale)')))
    socket.push(event(3, tab(1, 'three')))
    socket.push({ type: 'response', id: syncId, result: snapshot({ seq: 2, tabs: [tab(1, 'from snapshot')] }) })
    await until(() => s.view.status.kind === 'live')
    await until(() => s.view.model?.tabs.p1?.[0]?.title === 'three')
    socket.push(event(4, tab(1, 'four')))
    await until(() => s.view.model?.tabs.p1?.[0]?.title === 'four')
    s.stop()
  })

  it('the model follows a file’s events', async () => {
    const s = start()
    await until(() => StubSocket.opened.length === 1)
    serve(0)
    await until(() => s.view.status.kind === 'live')
    const socket = StubSocket.opened[0]!
    const file: FileInfo = {
      id: 7,
      project: 'p1',
      path: 'a.rs',
      opener: { kind: 'card' },
      preview: true,
      generation: 1,
    }
    socket.push({ type: 'event', topic: 'files.pane', seq: 1, data: { file } })
    await until(() => s.view.model?.files[7]?.path === 'a.rs')
    socket.push({ type: 'event', topic: 'files.closed', seq: 2, data: { file: 7, project: 'p1' } })
    await until(() => s.view.model?.files[7] === undefined)
    s.stop()
  })

  it('a gap triggers state.sync, and the new snapshot replaces the model', async () => {
    const s = start()
    await until(() => StubSocket.opened.length === 1)
    const socket = StubSocket.opened[0]!
    let syncs = 0
    socket.serve((r) => {
      if (r.method !== 'state.sync') return undefined
      syncs++
      const tabs = syncs === 1 ? [tab(1, 'a')] : [tab(1, 'a'), tab(2, 'b')]
      return { type: 'response', id: r.id, result: snapshot({ seq: syncs === 1 ? 0 : 5, tabs }) }
    })
    await until(() => s.view.status.kind === 'live')
    socket.push(event(1, tab(1, 'a1')))
    await until(() => s.view.model?.tabs.p1?.[0]?.title === 'a1')
    socket.push(event(5, tab(1, 'after a gap'))) // 2-4 were lost
    await until(() => syncs === 2)
    await until(() => s.view.model?.tabs.p1?.length === 2)
    s.stop()
  })

  it('a dropped connection reconnects with backoff, syncs again and re-announces the client', async () => {
    const s = start()
    s.setAppearance({ termFg: '#111111', termBg: '#eeeeee', cursor: '#cc6600' })
    const clients: (number | null)[] = []
    s.onClient((c) => clients.push(c ? c.connection : null))
    await until(() => StubSocket.opened.length === 1)
    for (const sock of [StubSocket.opened[0]!]) sock.serve((r) => ({ type: 'response', id: r.id, result: r.method === 'state.sync' ? snapshot() : {} }))
    await until(() => s.view.status.kind === 'live')
    expect(StubSocket.opened[0]!.requests.map((r) => r.method)).toEqual(['state.sync', 'client.appearance'])
    StubSocket.opened[0]!.serverClose(1006)
    await until(() => s.view.status.kind === 'reconnecting')
    expect(s.view.status).toEqual({ kind: 'reconnecting', attempt: 1, inMs: 500, at: expect.any(Number) })
    await until(() => StubSocket.opened.length === 2)
    StubSocket.opened[1]!.serve((r) => ({ type: 'response', id: r.id, result: r.method === 'state.sync' ? snapshot() : {} }))
    await until(() => s.view.status.kind === 'live')
    expect(StubSocket.opened[1]!.requests.map((r) => r.method)).toEqual(['state.sync', 'client.appearance'])
    expect(clients).toEqual([7, null, 7])
    s.stop()
  })

  it('a reconnect to a daemon serving another client build marks the page updated; the same build does not', async () => {
    const builds = ['a', 'a', 'b']
    StubSocket.hello = () => ({
      type: 'welcome',
      protocol: 2,
      principal: { kind: 'owner', device: 'd1', trusted: false },
      connection: 7,
      client: builds[StubSocket.opened.length - 1]!,
    })
    const s = start()
    for (const n of [0, 1, 2]) {
      await until(() => StubSocket.opened.length === n + 1)
      serve(n)
      await until(() => s.view.status.kind === 'live')
      expect(s.view.updated, `after welcome ${n + 1} (${builds[n]})`).toBe(n === 2)
      if (n < 2) {
        StubSocket.opened[n]!.serverClose(1006)
        await until(() => s.view.status.kind === 'reconnecting')
      }
    }
    s.stop()
  })

  it('a daemon that welcomes and closes at once is retried with a growing backoff, not every half second', async () => {
    const s = start()
    for (const n of [0, 1]) {
      await until(() => StubSocket.opened.length === n + 1)
      serve(n)
      await until(() => s.view.status.kind === 'live')
      StubSocket.opened[n]!.serverClose(1006)
      await until(() => s.view.status.kind === 'reconnecting')
      expect(s.view.status).toMatchObject({ kind: 'reconnecting', attempt: n + 1 })
    }
    s.stop()
  })

  it('a close before welcome is a failed connect at once, retried after the first backoff step', async () => {
    StubSocket.hello = () => {
      const sock = StubSocket.opened.at(-1)!
      queueMicrotask(() => sock.serverClose(1011, 'restarting'))
      return null
    }
    const s = start()
    const t0 = Date.now()
    await until(() => s.view.status.kind === 'reconnecting')
    expect(Date.now() - t0).toBeLessThan(1000)
    StubSocket.hello = null
    await until(() => StubSocket.opened.length === 2)
    StubSocket.opened[1]!.serve((r) => ({ type: 'response', id: r.id, result: r.method === 'state.sync' ? snapshot() : {} }))
    await until(() => s.view.status.kind === 'live')
    s.stop()
  })

  it('a stop is not a lost connection: said so, retried quietly, and live again when the daemon is back', async () => {
    const s = start()
    await until(() => StubSocket.opened.length === 1)
    serve(0)
    await until(() => s.view.status.kind === 'live')
    StubSocket.opened[0]!.serverClose(CLOSE_DAEMON_STOPPED, 'stopped')
    await until(() => s.view.status.kind === 'stopped')
    expect(s.view.model, 'nothing stale is shown').toBeNull()
    // A failed try keeps it stopped: no reconnect countdown.
    StubSocket.hello = () => {
      const sock = StubSocket.opened.at(-1)!
      queueMicrotask(() => sock.serverClose(1006))
      return null
    }
    s.retryNow()
    await until(() => StubSocket.opened.length === 2)
    await new Promise((r) => setTimeout(r, 50))
    expect(s.view.status.kind).toBe('stopped')
    StubSocket.hello = null
    s.retryNow()
    await until(() => StubSocket.opened.length === 3)
    serve(2)
    await until(() => s.view.status.kind === 'live')
    s.stop()
  })

  it('backoff doubles from 0.5 s to a 5 s cap', () => {
    expect([1, 2, 3, 4, 5, 9].map(backoffMs)).toEqual([500, 1000, 2000, 4000, 5000, 5000])
  })

  it('appearance is sent again only when it changes', async () => {
    const s = start()
    await until(() => StubSocket.opened.length === 1)
    const socket = StubSocket.opened[0]!
    socket.serve((r) => ({ type: 'response', id: r.id, result: r.method === 'state.sync' ? snapshot() : {} }))
    await until(() => s.view.status.kind === 'live')
    const a = { termFg: '#111111', termBg: '#eeeeee', cursor: '#cc6600' }
    s.setAppearance(a)
    s.setAppearance({ ...a })
    s.setAppearance({ ...a, termBg: '#000000' })
    await until(() => socket.requests.filter((r) => r.method === 'client.appearance').length === 2)
    s.stop()
  })
})

function startApp(tickets: () => Promise<string>) {
  const keys = memoryStorage()
  const s = new Session({ url: 'ws://x/ws', role: 'owner', keys, flags: memoryStorage(), reload: () => {}, credential: tickets })
  s.start()
  return { s, keys }
}

describe('in the desktop app: a window ticket for every connection', () => {
  it('each connection has its own ticket', async () => {
    let n = 0
    const { s, keys } = startApp(async () => `ticket-${++n}`)
    await until(() => StubSocket.opened.length === 1)
    serve(0)
    await until(() => s.view.status.kind === 'live')
    StubSocket.opened[0]!.serverClose(1006)
    await until(() => StubSocket.opened.length === 2)
    serve(1)
    await until(() => s.view.status.kind === 'live')
    expect(StubSocket.opened.map((o) => o.hello?.token)).toEqual(['ticket-1', 'ticket-2'])
    expect(keys.getItem(CREDENTIAL_KEY.owner), 'a ticket is never stored').toBeNull()
    s.stop()
  })

  it('a late ticket asks for another', async () => {
    let n = 0
    StubSocket.hello = (h) =>
      h.token === 'ticket-1'
        ? { type: 'error', id: null, error: { code: 'unauthenticated', message: 'x' } }
        : StubSocket.opened.at(-1)!.onHello(h)
    const { s } = startApp(async () => `ticket-${++n}`)
    await until(() => s.view.status.kind === 'reconnecting')
    expect(s.view.status.kind).not.toBe('signedOut')
    await until(() => StubSocket.opened.length === 2)
    serve(1)
    await until(() => s.view.status.kind === 'live')
    expect(StubSocket.opened[1]!.hello?.token).toBe('ticket-2')
    s.stop()
  })

  it('a ticket that cannot be had is reconnecting, never signed out', async () => {
    let fail = true
    const { s } = startApp(async () => {
      if (fail) throw new Error('main is not connected')
      return 'ticket'
    })
    await until(() => s.view.status.kind === 'reconnecting')
    expect(StubSocket.opened.length).toBe(0)
    fail = false
    s.retryNow()
    await until(() => StubSocket.opened.length === 1)
    serve(0)
    await until(() => s.view.status.kind === 'live')
    s.stop()
  })
})
