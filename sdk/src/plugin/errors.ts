// The one error every `ctx` call and every page call rejects with.

/**
 * Closed within a major: a new code would be a breaking change.
 * - `refused`: no right, or the target is unknown or not yours (the same answer, on purpose).
 * - `badParams`: the call itself is wrong; the message says which value.
 * - `limited`: a cap was reached; nothing was cut. `retryMs` says when to try again, when it is known.
 * - `failed`: the work ran and failed.
 * - `timeout`: the deadline passed.
 * - `cancelled`: the caller's signal aborted it, or the plugin is stopping.
 * - `unavailable`: nothing can answer now (no provider, the secret store is locked, not built in this version).
 */
export type ErrorCode = 'refused' | 'badParams' | 'limited' | 'failed' | 'timeout' | 'cancelled' | 'unavailable'

/**
 * The optional parts of an error.
 * @input
 */
export interface AgentloftErrorInit {
  /** More detail, for code to branch on: an open set of words such as `locked`, `dirty`, `noGesture`. */
  readonly reason?: string
  /** With `limited`: milliseconds until the call may succeed. */
  readonly retryMs?: number
}

const MARK = Symbol.for('agentloft.error')

export class AgentloftError extends Error {
  readonly code: ErrorCode
  readonly reason?: string
  readonly retryMs?: number

  constructor(code: ErrorCode, message: string, init?: AgentloftErrorInit) {
    super(message)
    this.name = 'AgentloftError'
    this.code = code
    if (init?.reason !== undefined) this.reason = init.reason
    if (init?.retryMs !== undefined) this.retryMs = init.retryMs
    Object.defineProperty(this, MARK, { value: true })
  }

  /** True for an `AgentloftError`, even one from another copy of this module (`instanceof` is not, across copies). */
  static is(e: unknown): e is AgentloftError {
    return typeof e === 'object' && e !== null && (e as Record<symbol, unknown>)[MARK] === true
  }
}
