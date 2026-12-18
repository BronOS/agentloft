// A stand-in for the host's runtime core (deno-host/src/rpc.ts) for tests with no daemon: it records every call with
// the cause the async context gives it while that handler runs (as the real one does: work left behind acts as the
// plugin), answers from a script, holds signals until a listener comes, and runs
// plugin.call handlers inside an async context holding their From, as the real one does.

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Rpc } from '../../../deno-host/src/ctx/host.ts'
import type { From } from '../../src/plugin.gen.ts'
import { AgentloftError } from '../../src/plugin/errors.ts'

export interface Recorded {
  readonly method: string
  readonly params: Record<string, unknown>
  /** The `plugin.call` this call was made for, from the async context. */
  readonly for?: number
  readonly timeoutMs?: number
}

type Answer = (params: Record<string, unknown>) => unknown

export class FakeRpc implements Rpc {
  readonly calls: Recorded[] = []
  readonly answers = new Map<string, Answer>()
  readonly written = new Map<number, Uint8Array[]>()
  readonly readable = new Map<number, Uint8Array[]>()
  #als = new AsyncLocalStorage<{ from: From | undefined; call: number; signal: AbortSignal }>()
  #handlers = new Map<string, (payload: unknown, from: From | undefined, signal: AbortSignal) => unknown>()
  #listeners = new Map<number, (data: unknown) => void>()
  #held = new Map<number, unknown[]>()
  #nextCall = 1
  /** The plugin.call handlers still running: a cause counts only while its handler runs. */
  #running = new Set<number>()
  #nextStream = 1000
  #nextSub = 1

  /** Answers `method` with `answer(params)`; a thrown value is the wire error. */
  answer(method: string, answer: Answer | unknown): this {
    this.answers.set(method, typeof answer === 'function' ? (answer as Answer) : () => answer)
    return this
  }

  /** A new subscription id, as a watch's answer would carry. */
  sub(): number {
    return this.#nextSub++
  }

  async call(method: string, params: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown> {
    const store = this.#als.getStore()
    const p = (params ?? {}) as Record<string, unknown>
    const rec: { -readonly [K in keyof Recorded]: Recorded[K] } = { method, params: p }
    if (store !== undefined) {
      const running = this.#running.has(store.call)
      // Refused here, as the real core does: an aborted call's handler, and work a guest's call left behind.
      if (running && store.signal.aborted) throw new AgentloftError('cancelled', 'the call was aborted')
      if (!running && guestCaused(store.from)) {
        throw new AgentloftError('cancelled', "the guest's call has ended", { reason: 'callEnded' })
      }
      if (running) rec.for = store.call
    }
    if (options?.timeoutMs !== undefined) rec.timeoutMs = options.timeoutMs
    this.calls.push(rec)
    await Promise.resolve()
    const a = this.answers.get(method)
    if (a === undefined) {
      if (method.endsWith('.watch')) return { sub: this.sub() }
      return {}
    }
    return a(p)
  }

  onSignal(sub: number, listener: (data: unknown) => void): Disposable {
    this.#listeners.set(sub, listener)
    for (const d of this.#held.get(sub) ?? []) listener(d)
    this.#held.delete(sub)
    return { [Symbol.dispose]: () => void this.#listeners.delete(sub) }
  }

  /** The daemon sending a signal on `sub`; held when no listener is there yet. */
  signal(sub: number, data: unknown): void {
    const l = this.#listeners.get(sub)
    if (l !== undefined) l(data)
    else this.#held.set(sub, [...(this.#held.get(sub) ?? []), data])
  }

  get listening(): number {
    return this.#listeners.size
  }

  handle(kind: string, handler: (payload: unknown, from: From | undefined, signal: AbortSignal) => unknown): Disposable {
    if (this.#handlers.has(kind)) throw new Error(`a second handler for ${kind}`)
    this.#handlers.set(kind, handler)
    return { [Symbol.dispose]: () => void this.#handlers.delete(kind) }
  }

  get handling(): string[] {
    return [...this.#handlers.keys()]
  }

  /** The daemon's `plugin.call`: runs the kind's handler in an async context holding `from`; resolves its reply.
   * `null` is the daemon's own call (a timer, a stop), which comes with no `from`. */
  invoke(kind: string, payload: unknown, given: From | null = OWNER): { id: number; reply: Promise<unknown>; abort(): void } {
    const from = given ?? undefined
    const handler = this.#handlers.get(kind)
    const id = this.#nextCall++
    const ac = new AbortController()
    const reply =
      handler === undefined
        ? Promise.reject(Object.assign(new Error(`no handler for ${kind}`), { code: 'unavailable' }))
        : this.#als.run({ from, call: id, signal: ac.signal }, async () => {
            this.#running.add(id)
            try {
              return await handler(payload, from, ac.signal)
            } finally {
              this.#running.delete(id)
            }
          })
    return { id, reply, abort: () => ac.abort() }
  }

  current(): From | null {
    const store = this.#als.getStore()
    return store !== undefined && this.#running.has(store.call) ? (store.from ?? null) : null
  }

  readonly streams = {
    read: (id: number): ReadableStream<Uint8Array> => {
      const chunks = this.readable.get(id) ?? []
      return new ReadableStream<Uint8Array>({
        start(c) {
          for (const ch of chunks) c.enqueue(ch)
          c.close()
        },
      })
    },
    write: (): { id: number; stream: WritableStream<Uint8Array> } => {
      const sid = this.#nextStream++
      const parts: Uint8Array[] = []
      this.written.set(sid, parts)
      return { id: sid, stream: new WritableStream<Uint8Array>({ write: (ch) => void parts.push(ch) }) }
    },
  }

  /** The calls of one method, in order. */
  of(method: string): Recorded[] {
    return this.calls.filter((c) => c.method === method)
  }
}

/** A guest's own call, or another plugin's service call made for a guest. */
const guestCaused = (from: From | undefined) => from !== undefined && (from.principal.kind === 'guest' || from.guest != null)

export const OWNER: From = { principal: { kind: 'owner' }, client: 7 }
export const GUEST: From = { principal: { kind: 'guest', access: 'read' }, client: 9 }
