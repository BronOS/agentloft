// Errors as the window sends them on the port.

import { AgentloftError, type ErrorCode } from '../../src/plugin/errors.ts'

/** An error as the window sends it on the port. */
export interface WireError {
  readonly code: string
  readonly message: string
  readonly reason?: string
  readonly retryMs?: number
}

const CODES: readonly string[] = ['refused', 'badParams', 'limited', 'failed', 'timeout', 'cancelled', 'unavailable']

/** An error from the window; a code this version does not know surfaces as `failed`, never as something wider. */
export function toError(e: WireError): AgentloftError {
  const known = CODES.includes(e.code)
  const init: { reason?: string; retryMs?: number } = {}
  const reason = known ? e.reason : e.code
  if (typeof reason === 'string') init.reason = reason
  if (typeof e.retryMs === 'number') init.retryMs = e.retryMs
  return new AgentloftError((known ? e.code : 'failed') as ErrorCode, String(e.message ?? ''), init)
}

