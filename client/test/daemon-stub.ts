// A stand-in for the daemon behind the WebSocket global, so unit tests drive the real sdk `Client` (its seq filter,
// held events and gap detection) rather than a fake of it. Each socket the page opens is a `StubSocket`; the test
// answers its requests with `respond` and pushes events and closes.

import type {
  ClientMessage,
  ProjectLayout,
  ServerMessage,
  StateSnapshot,
  TabInfo,
} from '@agentloft/sdk/protocol.gen.ts'

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void
type Request = Extract<ClientMessage, { type: 'request' }>

export class StubSocket {
  static opened: StubSocket[] = []
  /** When set, answers every socket's hello (a daemon that refuses everyone the same way). */
  static hello: ((h: Extract<ClientMessage, { type: 'hello' }>) => ServerMessage | null) | null = null
  binaryType = 'blob'
  readonly url: string
  hello: Extract<ClientMessage, { type: 'hello' }> | null = null
  readonly requests: Request[] = []
  closedWith: number | null = null
  #listeners = new Map<string, Set<Listener>>()
  #unanswered: Request[] = []
  /** Answers each request as it arrives; return undefined to leave it pending. */
  onRequest: (r: Request) => ServerMessage | undefined = () => undefined
  /** Answers hello; the default welcomes an owner. */
  onHello: (h: Extract<ClientMessage, { type: 'hello' }>) => ServerMessage | null = () => ({
    type: 'welcome',
    protocol: 2,
    principal: { kind: 'owner', device: 'd1', trusted: false },
    connection: 7,
    client: '',
  })

  constructor(url: string) {
    this.url = url
    StubSocket.opened.push(this)
    queueMicrotask(() => this.#emit('open', {}))
  }

  addEventListener(type: string, l: Listener): void {
    let set = this.#listeners.get(type)
    if (!set) this.#listeners.set(type, (set = new Set()))
    set.add(l)
  }

  removeEventListener(type: string, l: Listener): void {
    this.#listeners.get(type)?.delete(l)
  }

  send(text: string): void {
    const msg = JSON.parse(text) as ClientMessage
    if (msg.type === 'hello') {
      this.hello = msg
      const reply = (StubSocket.hello ?? this.onHello)(msg)
      if (reply) queueMicrotask(() => this.push(reply))
      return
    }
    this.requests.push(msg)
    const reply = this.onRequest(msg)
    if (reply) queueMicrotask(() => this.push(reply))
    else this.#unanswered.push(msg)
  }

  /** Answers requests with `fn` from now on, and the ones already waiting. */
  serve(fn: (r: Request) => ServerMessage | undefined): void {
    this.onRequest = fn
    const waiting = this.#unanswered
    this.#unanswered = []
    for (const r of waiting) {
      const reply = fn(r)
      if (reply) queueMicrotask(() => this.push(reply))
      else this.#unanswered.push(r)
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.closedWith !== null) return
    this.closedWith = code
    queueMicrotask(() => this.#emit('close', { code, reason }))
  }

  /** The daemon sends a message. */
  push(msg: ServerMessage): void {
    this.#emit('message', { data: JSON.stringify(msg) })
  }

  /** The daemon closes the connection. */
  serverClose(code: number, reason = ''): void {
    if (this.closedWith !== null) return
    this.closedWith = code
    this.#emit('close', { code, reason })
  }

  #emit(type: string, event: { data?: unknown; code?: number; reason?: string }): void {
    for (const l of this.#listeners.get(type) ?? []) l(event)
  }
}

/** A snapshot; unless given, each project's layout is its tabs in order, every one in the main area. */
export function snapshot(over: Partial<StateSnapshot> = {}): StateSnapshot {
  const s: Omit<StateSnapshot, 'layouts'> = {
    seq: 0,
    me: { kind: 'owner', device: 'd1', trusted: false },
    pages: [],
    rooms: [],
    files: [],
    projects: [{ id: 'p1', name: 'harbor', color: 'blue', open: true, folder: '/tmp/harbor' }],
    tabs: [],
    settings: null,
    access: null,
    recent: [],
    plugins: [],
    views: [],
    actions: [],
    ...over,
  }
  const layouts = s.projects.map((p) => flatLayout(p.id, s.tabs))
  return { ...s, layouts: over.layouts ?? layouts }
}

/** A project's layout with its tabs in the main area, in order. */
export function flatLayout(project: string, tabs: readonly TabInfo[], rev = 0): ProjectLayout {
  const main = tabs.filter((t) => t.project === project).map((t) => ({ kind: 'pane' as const, terminal: t.terminal }))
  return { project, rev, layout: { main, left: [], right: [], bottom: [], overlays: [], slots: [] }, repaired: [] }
}

export function memoryStorage(): Storage {
  const m = new Map<string, string>()
  return {
    get length() {
      return m.size
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  }
}
