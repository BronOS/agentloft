// A typed client of the daemon's protocol (foundations §6). `call` is typed by the method name alone: the
// params and result types come from the generated `Methods` map, so a client cannot send a method the
// protocol lacks or params of the wrong shape without a type error. Events are typed by topic from `Events`;
// terminal bytes arrive as binary frames (`frames.ts`), handed to `onFrame` handlers synchronously, in order.
//
// State follows ADR 0019: `sync()` fetches a snapshot and marks where this connection's event stream stood when it
// was taken; events of the topics the snapshot covers are delivered only past that mark, and an event that arrives
// while the snapshot is on its way is held until the caller has had it. A gap in the stream calls `onResync`.
//
// Browser-safe: no node: imports, no Buffer.

import { decodeFrame, type Frame } from './frames.ts'
import {
  PROTOCOL_VERSION,
  type ClientMessage,
  type ErrorCode,
  type Events,
  type Methods,
  type PrincipalKind,
  type LayoutRefusal,
  type ServerMessage,
  type StateSnapshot,
} from './protocol.gen.ts'

export type { Frame, OutputFrame, SnapshotFrame } from './frames.ts'

/** A request the daemon answered with an error, or a connection it refused. */
export class ProtocolError extends Error {
  readonly code: ErrorCode
  /** With `limited` only: milliseconds until the call may succeed. */
  readonly retryMs: number | undefined
  /** With `failed` from a layout change only: why it changed nothing. */
  readonly refusal: LayoutRefusal | undefined
  /** The daemon's word a program can match (`notBuilt`, `backendDown`, …), when it gave one. */
  readonly reason: string | undefined
  constructor(code: ErrorCode, message: string, retryMs?: number, refusal?: LayoutRefusal, reason?: string) {
    super(`${code}: ${message}`)
    this.code = code
    this.retryMs = retryMs
    this.refusal = refusal
    this.reason = reason
  }
}

/** The connection closed before the daemon's welcome (or its error): the daemon went away mid-handshake, or ended
 * the connection. Surfaced at once, so a caller does not wait out the welcome timeout. */
export class ClosedBeforeWelcome extends ProtocolError {
  readonly closeCode: number
  constructor(closeCode: number, reason: string) {
    super('failed', `the connection closed before welcome (${closeCode}${reason ? `: ${reason}` : ''})`)
    this.closeCode = closeCode
  }
}

/** A call that got no answer because there is no connection: it closed, or there is none yet. */
export class ConnectionClosed extends ProtocolError {
  constructor(message = 'connection closed') {
    super('failed', message)
  }
}

/** How a connection ended: the WebSocket close code and reason (1008 `outbox full` when this client fell too far
 * behind on responses; `BAD_FRAME` when this client closed it on a binary frame it could not decode). */
export type Closed = { code: number; reason: string }

/** The close code this client uses when the daemon sends a binary frame it cannot decode. */
export const BAD_FRAME = 4000

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void }
type EventHandler = (data: never, seq: number) => void
type Held = { topic: string; data: unknown; seq: number }

/** The topics a snapshot covers: their events are delivered only past the snapshot's `seq`. `terminal.size` and
 * `frame.event` are not among them and are always delivered. */
export const SNAPSHOT_TOPICS: ReadonlySet<string> = new Set([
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
  'browser.changed',
  'browser.closed',
  'room.changed',
  'room.deleted',
  'files.pane',
  'files.closed',
])

export class Client {
  readonly principal: PrincipalKind
  /** This connection's id: a terminal's size owner is named by it. */
  readonly connection: number
  /** The web client build the daemon serves (empty when none). A page built otherwise is out of date: the daemon
   * was updated under it. */
  readonly client: string
  /** Resolves once the connection is closed, by either side. */
  readonly closed: Promise<Closed>
  readonly #ws: WebSocket
  readonly #pending = new Map<number, Pending>()
  /** The connection has closed: a call now would never be answered. */
  #gone = false
  readonly #frameHandlers = new Set<(frame: Frame) => void>()
  readonly #eventHandlers = new Map<string, Set<EventHandler>>()
  readonly #resyncHandlers = new Set<() => void>()
  #nextId = 1
  /** The last snapshot's `seq`: snapshot-topic events at or below it are already in it. */
  #mark = 0
  /** The last event's `seq`, to find a gap. */
  #lastSeq = 0
  /** Syncs in flight; while any is, snapshot-topic events are held. */
  #syncing = 0
  #held: Held[] = []

  private constructor(ws: WebSocket, principal: PrincipalKind, connection: number, client: string) {
    this.#ws = ws
    this.principal = principal
    this.connection = connection
    this.client = client
    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') this.#onText(event.data)
      else this.#onBinary(event.data as ArrayBuffer)
    })
    this.closed = new Promise((resolve) => {
      ws.addEventListener('close', (event) => {
        this.#gone = true
        this.#failAll(new ConnectionClosed())
        resolve({ code: event.code, reason: event.reason })
      })
    })
  }

  /** Opens a connection and says hello. Rejects with the daemon's error when it refuses the token. `make` opens the
   * socket (a desktop app passes one over the daemon's local socket); by default a browser WebSocket to `url`. */
  static connect(
    url: string,
    token: string,
    timeoutMs = 10_000,
    make: (url: string) => WebSocket = (u) => new WebSocket(u),
  ): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = make(url)
      ws.binaryType = 'arraybuffer'
      const timer = setTimeout(() => {
        ws.close()
        reject(new ProtocolError('failed', `no welcome within ${timeoutMs} ms`))
      }, timeoutMs)
      const done = (fn: () => void) => {
        clearTimeout(timer)
        ws.removeEventListener('message', onFirst)
        ws.removeEventListener('close', onClose)
        fn()
      }
      const onClose = (event: CloseEvent) => done(() => reject(new ClosedBeforeWelcome(event.code, event.reason)))
      const onFirst = (event: MessageEvent) => {
        if (typeof event.data !== 'string') {
          done(() => reject(new ProtocolError('badMessage', 'expected welcome, got a binary frame')))
          return
        }
        const msg = JSON.parse(event.data) as ServerMessage
        if (msg.type === 'welcome') done(() => resolve(new Client(ws, msg.principal, msg.connection, msg.client)))
        else if (msg.type === 'error') done(() => reject(new ProtocolError(msg.error.code, msg.error.message)))
        else done(() => reject(new ProtocolError('badMessage', `expected welcome, got ${msg.type}`)))
      }
      ws.addEventListener('message', onFirst)
      ws.addEventListener('close', onClose)
      ws.addEventListener('error', () => done(() => reject(new ProtocolError('failed', `cannot connect to ${url}`))))
      ws.addEventListener('open', () => {
        const hello: ClientMessage = { type: 'hello', token, protocol: PROTOCOL_VERSION }
        ws.send(JSON.stringify(hello))
      })
    })
  }

  /** Calls a method. Every request is answered (foundations §6); a refusal rejects with code `refused`. */
  call<M extends keyof Methods>(method: M, params: Methods[M]['params']): Promise<Methods[M]['result']> {
    if (this.#gone) return Promise.reject(new ConnectionClosed())
    const id = this.#nextId++
    const request: ClientMessage = { type: 'request', id, method, params }
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      this.#ws.send(JSON.stringify(request))
    })
  }

  /** Calls `handler` with every binary frame, synchronously and in order. Returns a function that stops it.
   *
   * Install it before `terminal.attach`: the snapshot frame follows the attach response at once, and a frame that
   * arrives with no handler is gone. */
  onFrame(handler: (frame: Frame) => void): () => void {
    this.#frameHandlers.add(handler)
    return () => this.#frameHandlers.delete(handler)
  }

  /** Fetches everything this connection may see and marks where its event stream stood. Snapshot-topic events at or
   * below the mark are dropped (already in the snapshot); those after it that arrive before the snapshot are held
   * and delivered once the caller has had the snapshot (after the promise's continuations run). */
  async sync(): Promise<StateSnapshot> {
    this.#syncing++
    let snapshot: StateSnapshot
    try {
      snapshot = await this.call('state.sync', {})
    } catch (e) {
      this.#syncing--
      if (this.#syncing === 0) setTimeout(() => this.#release(), 0)
      throw e
    }
    this.#mark = snapshot.seq
    this.#syncing--
    if (this.#syncing === 0) setTimeout(() => this.#release(), 0)
    return snapshot
  }

  /** Calls `handler` when this connection's event stream has a gap: the state may be stale, so call `sync()` again.
   * A new connection (after a reconnect) starts its own stream: sync it once connected. Returns a function that
   * stops it. */
  onResync(handler: () => void): () => void {
    this.#resyncHandlers.add(handler)
    return () => this.#resyncHandlers.delete(handler)
  }

  /** Calls `handler` with every event of `topic` this connection may see; for a topic the snapshot covers, only
   * events past the last `sync()`'s mark. Returns a function that stops it. */
  on<T extends keyof Events>(topic: T, handler: (data: Events[T], seq: number) => void): () => void {
    let handlers = this.#eventHandlers.get(topic)
    if (!handlers) {
      handlers = new Set()
      this.#eventHandlers.set(topic, handlers)
    }
    const h = handler as EventHandler
    handlers.add(h)
    return () => handlers.delete(h)
  }

  close(): void {
    this.#ws.close()
  }

  #onBinary(data: ArrayBuffer): void {
    let frame: Frame
    try {
      frame = decodeFrame(data)
    } catch {
      // Not a frame this client understands: the stream can no longer be trusted, so stop. The WebSocket API takes
      // only 1000 or 3000-4999 from a client (1002 throws and leaves the socket open): BAD_FRAME is in the 4000s.
      this.#ws.close(BAD_FRAME, 'bad frame')
      return
    }
    for (const handler of this.#frameHandlers) handler(frame)
  }

  #onText(data: string): void {
    const msg = JSON.parse(data) as ServerMessage
    if (msg.type === 'welcome') return
    if (msg.type === 'event') {
      this.#onEvent(msg.topic, msg.data, msg.seq)
      return
    }
    if (msg.id === null) return // an error about a frame we never sent unreadably; nothing waits on it
    const pending = this.#pending.get(msg.id)
    if (!pending) return
    this.#pending.delete(msg.id)
    if (msg.type === 'response') pending.resolve(msg.result)
    else pending.reject(new ProtocolError(msg.error.code, msg.error.message, msg.error.retryMs, msg.error.refusal, msg.error.reason))
  }

  #onEvent(topic: string, data: unknown, seq: number): void {
    const gap = seq !== ((this.#lastSeq + 1) >>> 0)
    this.#lastSeq = seq
    if (!SNAPSHOT_TOPICS.has(topic)) this.#deliver(topic, data, seq)
    else if (this.#syncing > 0 || this.#held.length > 0) this.#held.push({ topic, data, seq })
    else if (seq > this.#mark) this.#deliver(topic, data, seq)
    if (gap) for (const handler of [...this.#resyncHandlers]) handler()
  }

  /** Delivers what was held during a sync: past the mark only, in order. */
  #release(): void {
    if (this.#syncing > 0) return
    const held = this.#held
    this.#held = []
    for (const e of held) if (e.seq > this.#mark) this.#deliver(e.topic, e.data, e.seq)
  }

  #deliver(topic: string, data: unknown, seq: number): void {
    for (const handler of this.#eventHandlers.get(topic) ?? []) handler(data as never, seq)
  }

  #failAll(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
  }
}
