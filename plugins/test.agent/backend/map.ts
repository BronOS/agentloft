// What a hook means, one to one: the stand-in (run by this adapter) names its events after the statuses, so a test
// drives every status, and a value outside the list, directly. Pure, so `deno test` checks it without a host.

/** The statuses an adapter may report. */
export const REPORTED = ['busy', 'waiting', 'needsYou'] as const
export type Reported = (typeof REPORTED)[number]

export interface Answer {
  status?: Reported
  sessionId?: string
  title?: string
}

type Payload = { [key: string]: unknown } | null | undefined

/** The event as the status when it is one, the payload's `session_id` and `title`; anything else answers nothing. */
export function mapHook(event: string, payload: unknown): Answer {
  const p: Payload = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as { [key: string]: unknown })
    : null
  const out: Answer = {}
  if ((REPORTED as readonly string[]).includes(event)) out.status = event as Reported
  if (typeof p?.session_id === 'string') out.sessionId = p.session_id
  if (typeof p?.title === 'string') out.title = p.title
  return out
}

/** The reply a `waiting` hook carries (the stand-in's Stop), as `latestReply` keeps it. */
export function replyOf(event: string, payload: unknown, at: string): { markdown: string; at: string; turnId: string } | null {
  if (event !== 'waiting' || payload === null || typeof payload !== 'object') return null
  const p = payload as { [key: string]: unknown }
  if (typeof p.last_assistant_message !== 'string') return null
  return { markdown: p.last_assistant_message, at, turnId: typeof p.turn_id === 'string' ? p.turn_id : at }
}

/** `key=value` arguments, as an object (values parsed as JSON when they parse). */
export function opts(args: readonly string[]): Record<string, unknown> {
  const o: Record<string, unknown> = {}
  for (const a of args) {
    const i = a.indexOf('=')
    if (i <= 0) continue
    const v = a.slice(i + 1)
    try {
      o[a.slice(0, i)] = JSON.parse(v)
    } catch {
      o[a.slice(0, i)] = v
    }
  }
  return o
}
