// A text on its way to the disk (ADR 0058): `files.save` says what it is based on and gives a token, `PUT /u/<token>` takes
// the text, once. An answer that did not come says nothing about the file: only reading it does.

import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileSaved, WireError } from '@agentloft/sdk/protocol.gen.ts'
import { refusalWords, type Call } from '../main/actions.ts'

/** What became of a save. */
export type Saving =
  | { kind: 'saved'; revision: string; size: number }
  /** The file is not what the text is based on; `other`: the file beside it with a second text of somebody's. */
  | { kind: 'stale'; other: string | null }
  /** It may be on the disk or not. */
  | { kind: 'lost' }
  /** Nothing was sent: there is no connection. */
  | { kind: 'offline' }
  /** The pane is closed, or shows another file. */
  | { kind: 'moved' }
  | { kind: 'busy'; retryMs: number }
  /** Why not, for the person. */
  | { kind: 'failed'; why: string }

/** The most bytes a text may have to be saved (the daemon's own cap, asked before a text is sent). */
export const SAVE_MAX = 5 * 1024 * 1024
/** How long the daemon may take with one text. */
const DEADLINE = 60_000

const TOO_BIG = 'The text is over 5 MB, the most that can be saved here.'
/** The person allowed files there to be shown, and not yet to be changed. */
export const SHOW_ONLY = 'Files in that folder may only be shown so far.'
const WHY: Record<string, string> = {
  notText: 'The file is not text any more.',
  notUtf8: 'The file is not UTF-8, and a save would change letters nobody typed.',
  tooBig: TOO_BIG,
  hardLinks: 'The file has other names (hard links), and a save would leave them with the old text.',
  noWrite: 'agentloft may not change this file, or its folder.',
  runs: 'The file can make something run, so only agentloft’s own editor changes it.',
  viewOnly: 'What opens this file here only shows it now.',
  noSpace: 'The disk is full.',
  notFile: 'There is something else under this name now, not a file.',
  outside: 'The file is outside the project now.',
  showOnly: SHOW_ONLY,
}

/** Why a file cannot be changed, in words; null for a reason this window does not know. */
export const whyNot = (reason: string | undefined): string | null => (reason !== undefined && Object.hasOwn(WHY, reason) ? WHY[reason]! : null)

/** What a refusal means for the text. `anew`: it was to make the file again, so what is not there is its folder. */
function refusal(e: { code: string; reason?: string | undefined; message: string; retryMs?: number | undefined }, words: string, anew: boolean): Saving {
  if (anew && (e.reason === 'notFound' || e.reason === 'notDir')) return { kind: 'failed', why: 'The folder it was in is gone too.' }
  switch (e.reason) {
    case 'stale':
    case 'notFound':
    case 'notDir':
      return { kind: 'stale', other: null }
    case 'kept':
      return { kind: 'stale', other: / as (.+)$/s.exec(e.message)?.[1] ?? 'a file whose name starts with .al-' }
    case 'changed':
      return { kind: 'moved' }
  }
  if (e.code === 'limited') return { kind: 'busy', retryMs: e.retryMs ?? 1000 }
  return { kind: 'failed', why: whyNot(e.reason) ?? words }
}

export interface SaveDeps {
  call: Call
  fetch?: typeof globalThis.fetch
}

/** Saves `text` over the version `revision`, or makes the file again (null). `named` hears the save's number before the
 * text is sent: the daemon may tell of the change before it answers. */
export async function saveText(pane: { file: number; generation: number }, revision: string | null, text: string, d: SaveDeps, named: (save: number) => void): Promise<Saving> {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length > SAVE_MAX) return { kind: 'failed', why: TOO_BIG }
  let to: string
  try {
    const begun = await d.call('files.save', { ...pane, ...(revision === null ? {} : { revision }) })
    named(begun.save)
    to = `/u/${begun.token}`
  } catch (e) {
    if (e instanceof ConnectionClosed) return { kind: 'offline' }
    // The daemon has no such pane.
    if (e instanceof ProtocolError && e.code === 'badParams') return { kind: 'moved' }
    return e instanceof ProtocolError ? refusal(e, refusalWords(e), revision === null) : { kind: 'failed', why: refusalWords(e) }
  }
  const put = d.fetch ?? ((...a: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...a))
  try {
    const answer = await put(to, { method: 'PUT', body: bytes, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(DEADLINE) })
    if (answer.status === 200) {
      const saved = (await answer.json()) as FileSaved
      return { kind: 'saved', revision: saved.revision, size: saved.size }
    }
    if (answer.status === 204) return { kind: 'lost' }
    const { error } = (await answer.json()) as { error: WireError }
    return refusal(error, `${error.message.charAt(0).toUpperCase()}${error.message.slice(1)}.`, revision === null)
  } catch {
    // No answer, or one without a word: the address is in no error.
    return { kind: 'lost' }
  }
}
