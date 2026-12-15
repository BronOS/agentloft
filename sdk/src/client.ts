// A typed client of the daemon's protocol (foundations §6). `call` is typed by the method name alone: the
// params and result types come from the generated `Methods` map, so a client cannot send a method the
// protocol lacks or params of the wrong shape without a type error.

import {
  PROTOCOL_VERSION,
  type ClientMessage,
  type ErrorCode,
  type Methods,
  type PrincipalKind,
  type ServerMessage,
} from './protocol.gen.ts'

/** A request the daemon answered with an error, or a connection it refused. */
export class ProtocolError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.code = code
  }
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void }

export class Client {
  readonly principal: PrincipalKind
  readonly #ws: WebSocket
  readonly #pending = new Map<number, Pending>()
  #nextId = 1

  private constructor(ws: WebSocket, principal: PrincipalKind) {
    this.#ws = ws
    this.principal = principal
    ws.addEventListener('message', (event) => {
      // Binary frames carry terminal bytes; this client does not watch terminals yet.
      if (typeof event.data === 'string') this.#onFrame(event.data)
    })
    ws.addEventListener('close', () => this.#failAll(new ProtocolError('failed', 'connection closed')))
  }

  /** Opens a connection and says hello. Rejects with the daemon's error when it refuses the token. */
  static connect(url: string, token: string, timeoutMs = 10_000): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      const timer = setTimeout(() => {
        ws.close()
        reject(new ProtocolError('failed', `no welcome within ${timeoutMs} ms`))
      }, timeoutMs)
      const done = (fn: () => void) => {
        clearTimeout(timer)
        ws.removeEventListener('message', onFirst)
        fn()
      }
      const onFirst = (event: MessageEvent) => {
        const msg = JSON.parse(String(event.data)) as ServerMessage
        if (msg.type === 'welcome') done(() => resolve(new Client(ws, msg.principal)))
        else if (msg.type === 'error') done(() => reject(new ProtocolError(msg.error.code, msg.error.message)))
        else done(() => reject(new ProtocolError('badMessage', `expected welcome, got ${msg.type}`)))
      }
      ws.addEventListener('message', onFirst)
      ws.addEventListener('error', () => done(() => reject(new ProtocolError('failed', `cannot connect to ${url}`))))
      ws.addEventListener('open', () => {
        const hello: ClientMessage = { type: 'hello', token, protocol: PROTOCOL_VERSION }
        ws.send(JSON.stringify(hello))
      })
    })
  }

  /** Calls a method. Every request is answered (foundations §6); a refusal rejects with code `refused`. */
  call<M extends keyof Methods>(method: M, params: Methods[M]['params']): Promise<Methods[M]['result']> {
    const id = this.#nextId++
    const request: ClientMessage = { type: 'request', id, method, params }
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      this.#ws.send(JSON.stringify(request))
    })
  }

  close(): void {
    this.#ws.close()
  }

  #onFrame(data: string): void {
    const msg = JSON.parse(data) as ServerMessage
    if (msg.type === 'welcome' || msg.type === 'event') return
    if (msg.id === null) return // an error about a frame we never sent unreadably; nothing waits on it
    const pending = this.#pending.get(msg.id)
    if (!pending) return
    this.#pending.delete(msg.id)
    if (msg.type === 'response') pending.resolve(msg.result)
    else pending.reject(new ProtocolError(msg.error.code, msg.error.message))
  }

  #failAll(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
  }
}
