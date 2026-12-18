// One connection to the daemon at a time, for one role. It connects with the role's credential, syncs (a snapshot,
// then the changes past it: ADR 0019), syncs again on a gap, and reconnects with backoff when the connection drops.
//
// How a connection ends decides what comes next:
// - `unauthenticated` at hello, or a close with the access-removed code: the credential is dead. It is forgotten and
//   the client never reconnects: the owner sees the sign-in page, a guest "access ended".
// - `protocolMismatch`: the daemon was updated under this page. The key is kept and the page reloads once to fetch
//   the daemon's own client; a flag in `sessionStorage` stops a second reload, which shows a notice instead.
// - a close with the stopped code: the daemon was stopped on request. Said so, and retried quietly every 5 s: nothing
//   starts it again by itself, so it is not a lost connection.
// - anything else: reconnect, after 0.5 s doubling to 5 s.
//
// In the desktop app the page holds no key: `credential` (the bridge's `ticket`) gives a one-time window ticket for
// each connection. There `unauthenticated` is a late ticket, so it asks for another after the usual backoff and never
// signs out, and a ticket it cannot get is a reconnect.

import { Client, ClosedBeforeWelcome, ProtocolError } from '@agentloft/sdk/client.ts'
import {
  CLOSE_ACCESS_REMOVED,
  CLOSE_DAEMON_STOPPED,
  type ClientAppearanceParams,
  type Events,
  type Methods,
} from '@agentloft/sdk/protocol.gen.ts'
import { apply, fromSnapshot, type Change, type Model } from './model.ts'
import { forgetCredential, readCredential, type KeyStore, type Role } from './store.ts'

export type Status =
  | { kind: 'connecting' }
  | { kind: 'live' }
  /** `at`: when the next try starts (ms since the epoch), for a countdown. */
  | { kind: 'reconnecting'; attempt: number; inMs: number; at: number }
  /** The owner has no credential, or it was refused: the sign-in page. */
  | { kind: 'signedOut' }
  /** The guest has no credential, or its access was removed. */
  | { kind: 'ended' }
  /** A reload did not bring a client that matches the daemon. */
  | { kind: 'mismatch' }
  /** The daemon was stopped on request: tried again quietly every [`STOPPED_RETRY_MS`]. */
  | { kind: 'stopped' }

export interface View {
  readonly status: Status
  readonly model: Model | null
  /** A reconnect found a daemon serving another client build than the one this page loaded: a reload brings it. */
  readonly updated: boolean
}

/** The part of the sdk client a session uses (tests pass the real one over a stub WebSocket). */
export type LiveClient = Pick<
  Client,
  'connection' | 'principal' | 'client' | 'closed' | 'call' | 'on' | 'onFrame' | 'onResync' | 'sync' | 'close'
>

export interface SessionDeps {
  url: string
  role: Role
  /** `localStorage`: the credentials. */
  keys: KeyStore
  /** `sessionStorage`: the reload-once flag. */
  flags: KeyStore
  reload: () => void
  connect?: (url: string, token: string) => Promise<LiveClient>
  /** The desktop app's bridge `ticket`: asked for every connection, never stored. */
  credential?: () => Promise<string>
}

/** A connection that stayed up this long resets the reconnect backoff. */
export const STABLE_MS = 10_000

/** How often a stopped daemon is tried again. */
export const STOPPED_RETRY_MS = 5000

export const RELOADED_FLAG = 'agentloft.reloadedForVersion'

const TOPICS = [
  'project.changed',
  'project.removed',
  'layout.changed',
  'terminal.changed',
  'settings.changed',
  'access.changed',
  'plugin.changed',
  'plugin.removed',
  'action.changed',
  'view.changed',
  'view.removed',
] as const satisfies readonly (keyof Events)[]

export function backoffMs(attempt: number): number {
  return Math.min(5000, 500 * 2 ** Math.max(0, attempt - 1))
}

export class Session {
  readonly role: Role
  #deps: SessionDeps
  #view: View = { status: { kind: 'connecting' }, model: null, updated: false }
  /** The client build the first welcome named: the one this page was loaded from. */
  #build: string | null = null
  #listeners = new Set<() => void>()
  #clientListeners = new Set<(client: LiveClient | null) => void>()
  #client: LiveClient | null = null
  #appearance: ClientAppearanceParams | null = null
  #stopped = false
  #wake: (() => void) | null = null

  constructor(deps: SessionDeps) {
    this.#deps = deps
    this.role = deps.role
  }

  get view(): View {
    return this.#view
  }

  /** For `useSyncExternalStore`. */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  getView = (): View => this.#view

  /** The live client, synced; null between connections. */
  get client(): LiveClient | null {
    return this.#client
  }

  /** Calls `listener` with each new live client (after its first sync) and with null when it closes. */
  onClient(listener: (client: LiveClient | null) => void): () => void {
    this.#clientListeners.add(listener)
    return () => this.#clientListeners.delete(listener)
  }

  call<M extends keyof Methods>(method: M, params: Methods[M]['params']): Promise<Methods[M]['result']> {
    const client = this.#client
    if (!client) return Promise.reject(new ProtocolError('failed', 'not connected to agentloft'))
    return client.call(method, params)
  }

  /** The terminal colours this client shows; sent on every connect and whenever they change. */
  setAppearance(appearance: ClientAppearanceParams): void {
    const old = this.#appearance
    this.#appearance = appearance
    if (old && old.termFg === appearance.termFg && old.termBg === appearance.termBg && old.cursor === appearance.cursor)
      return
    this.#sendAppearance()
  }

  start(): void {
    void this.#run()
  }

  stop(): void {
    this.#stopped = true
    this.#wake?.()
    this.#client?.close()
  }

  /** Skips the wait before the next reconnect (the "Try now" button). */
  retryNow(): void {
    this.#wake?.()
  }

  async #run(): Promise<void> {
    const { role, keys, flags, url, credential } = this.#deps
    const connect = this.#deps.connect ?? ((u: string, t: string) => Client.connect(u, t))
    let attempt = 0
    // The daemon was stopped on request: until it answers again, every try is a quiet one.
    let daemonStopped = false
    while (!this.#stopped) {
      let token: string | null
      if (credential) {
        try {
          token = await credential()
        } catch {
          if (daemonStopped) await this.#waitStopped()
          else await this.#wait(++attempt)
          continue
        }
      } else {
        token = readCredential(role, keys)
        if (token === null) return this.#end()
      }
      let client: LiveClient
      try {
        client = await connect(url, token)
      } catch (e) {
        const dead = e instanceof ClosedBeforeWelcome && e.closeCode === CLOSE_ACCESS_REMOVED
        if (dead || (e instanceof ProtocolError && e.code === 'unauthenticated')) {
          if (credential) {
            await this.#wait(++attempt)
            continue
          }
          forgetCredential(role, keys)
          return this.#end()
        }
        if (e instanceof ProtocolError && e.code === 'protocolMismatch') {
          if (flags.getItem(RELOADED_FLAG) === null) {
            flags.setItem(RELOADED_FLAG, '1')
            this.#deps.reload()
          } else this.#set({ status: { kind: 'mismatch' } })
          return
        }
        if (daemonStopped) await this.#waitStopped()
        else await this.#wait(++attempt)
        continue
      }
      daemonStopped = false
      if (this.#stopped) return client.close()
      flags.removeItem(RELOADED_FLAG)
      const since = Date.now()
      const live = this.#live(client)
      const { code } = await client.closed
      // The backoff starts over only after a connection that lasted: a daemon that welcomes and then closes at
      // once is not hammered every half second.
      if (Date.now() - since >= STABLE_MS) attempt = 0
      await live.catch(() => {})
      this.#client = null
      for (const listener of this.#clientListeners) listener(null)
      if (code === CLOSE_ACCESS_REMOVED && !credential) {
        forgetCredential(role, keys)
        return this.#end()
      }
      if (code === CLOSE_DAEMON_STOPPED) {
        daemonStopped = true
        attempt = 0
        await this.#waitStopped()
        continue
      }
      await this.#wait(++attempt)
    }
  }

  async #live(client: LiveClient): Promise<void> {
    // Handlers first: the snapshot's own events are held by the client until it has been applied.
    for (const topic of TOPICS) client.on(topic, (data) => this.#change({ topic, data } as Change))
    client.onResync(() => void this.#sync(client).catch(() => {}))
    await this.#sync(client)
    this.#client = client
    this.#build ??= client.client
    this.#set({ status: { kind: 'live' }, updated: this.#view.updated || client.client !== this.#build })
    this.#sendAppearance()
    for (const listener of this.#clientListeners) listener(client)
  }

  async #sync(client: LiveClient): Promise<void> {
    const snapshot = await client.sync()
    // Applied at once, with nothing awaited in between: the events after the snapshot are released right after.
    this.#set({ model: fromSnapshot(snapshot) })
  }

  #change(change: Change): void {
    if (this.#view.model) this.#set({ model: apply(this.#view.model, change) })
  }

  #sendAppearance(): void {
    const appearance = this.#appearance
    if (!appearance || !this.#client) return
    this.#client.call('client.appearance', appearance).catch(() => {})
  }

  #end(): void {
    this.#set({ status: { kind: this.role === 'owner' ? 'signedOut' : 'ended' }, model: null })
  }

  async #wait(attempt: number): Promise<void> {
    const inMs = backoffMs(attempt)
    this.#set({ status: { kind: 'reconnecting', attempt, inMs, at: Date.now() + inMs } })
    await this.#sleep(inMs)
  }

  async #waitStopped(): Promise<void> {
    this.#set({ status: { kind: 'stopped' }, model: null })
    await this.#sleep(STOPPED_RETRY_MS)
  }

  /** Waits `inMs`, or less when "Try now" wakes it. */
  async #sleep(inMs: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, inMs)
      function done() {
        clearTimeout(timer)
        resolve()
      }
      this.#wake = done
    })
    this.#wake = null
  }

  #set(next: Partial<View>): void {
    this.#view = { ...this.#view, ...next }
    for (const listener of this.#listeners) listener()
  }
}
