// A file's content on its way to a pane (ADR 0058): `files.read` says what the file is and gives a token, `GET /d/<token>`
// the bytes, once. The answer breaks off, or is empty, when the file changed on the way or the token came too late: then
// it is asked for anew, a few times and no more.

import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo, FilesReadResult } from '@agentloft/sdk/protocol.gen.ts'
import type { Call } from '../main/actions.ts'

/** What became of reading a file. */
export type FileRead =
  | { kind: 'text'; text: string; is: FilesReadResult }
  | { kind: 'bytes'; bytes: ArrayBuffer; is: FilesReadResult }
  /** What it is, when that was all the question. */
  | { kind: 'facts'; is: FilesReadResult }
  /** Not text: only what it is. */
  | { kind: 'other'; is: FilesReadResult }
  | { kind: 'gone' }
  /** It changed each time it was read. */
  | { kind: 'restless' }
  /** Nothing to say: the pane shows another file, nobody waits any more, or the connection dropped (read on the next). */
  | { kind: 'stale' }
  | { kind: 'failed'; error: unknown }

/** The waits before each new try, in ms: with the first one, four tries. */
export const PAUSES = [150, 400, 1000] as const
/** The longest one wait the daemon asks for is followed. */
const LONGEST_MS = 3000

export interface ReadDeps {
  call: Call
  fetch?: typeof globalThis.fetch
  pause?: (ms: number) => Promise<void>
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const reasonOf = (e: unknown) => (e instanceof ProtocolError ? e.reason : undefined)

/** How long a request that is given up may still go on without an answer, so that its token is spent. */
const SPEND_MS = 1000

/** The bytes a token stands for; null when they did not come whole, `busy` when the daemon sends this window too many already (the
 * token is spent all the same). The token goes nowhere else: not into an error. It is
 * asked for even when nobody waits any more: one left unspent counts against the whole window until it is too late for it.
 * Who gives it up hears so at once, and the request ends behind them: as its answer begins, or a moment later. */
export async function take(get: typeof globalThis.fetch, bytes: { token: string; length: number }, signal: AbortSignal): Promise<ArrayBuffer | 'busy' | null> {
  const cut = new AbortController()
  let begun = false
  const read = async () => {
    try {
      const answer = await get(`/d/${bytes.token}`, { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: cut.signal })
      begun = true
      if (signal.aborted) cut.abort()
      if (cut.signal.aborted) return null
      if (answer.status !== 200) return answer.status === 429 ? 'busy' : null
      const got = await answer.arrayBuffer()
      return got.byteLength === bytes.length ? got : null
    } catch {
      return null
    }
  }
  let giveUp!: () => void
  const given = new Promise<null>((done) => {
    giveUp = () => {
      done(null)
      if (begun) cut.abort()
      else setTimeout(() => cut.abort(), SPEND_MS)
    }
  })
  if (signal.aborted) giveUp()
  else signal.addEventListener('abort', giveUp)
  try {
    return await Promise.race([read(), given])
  } finally {
    signal.removeEventListener('abort', giveUp)
  }
}

/** What is asked of a file: its text when it is text, its bytes as they are, or only what it is. */
export type FileAsk = 'text' | 'bytes' | 'facts'

/** Reads the file a pane shows now. */
export async function readFile(file: Pick<FileInfo, 'id' | 'generation'>, d: ReadDeps, signal: AbortSignal, ask: FileAsk = 'text'): Promise<FileRead> {
  const get = d.fetch ?? ((...a: Parameters<typeof globalThis.fetch>) => globalThis.fetch(...a))
  const pause = d.pause ?? sleep
  const at = { file: file.id, generation: file.generation }
  for (let n = 0; ; n++) {
    let wait: number | undefined = PAUSES[n]
    try {
      const is = await d.call('files.read', ask === 'facts' ? at : { ...at, form: ask })
      if (ask === 'facts') return signal.aborted ? { kind: 'stale' } : { kind: 'facts', is }
      const came = is.bytes ? await take(get, is.bytes, signal) : null
      const got = came === 'busy' ? null : came
      if (signal.aborted) return { kind: 'stale' }
      // Text in another encoding is most often this one, and it has a letter for every byte. The mark at a text's start is
      // no part of what is shown.
      if (got && ask === 'bytes') return { kind: 'bytes', bytes: got, is }
      if (got) return { kind: 'text', text: new TextDecoder(is.text?.utf8 === false ? 'windows-1252' : 'utf-8').decode(got), is }
    } catch (error) {
      if (signal.aborted || error instanceof ConnectionClosed) return { kind: 'stale' }
      const why = reasonOf(error)
      if (why === 'changed') return { kind: 'stale' }
      if (why === 'notFound' || why === 'notDir') return { kind: 'gone' }
      if (why === 'notText') {
        try {
          return { kind: 'other', is: await d.call('files.read', at) }
        } catch (e) {
          if (e instanceof ConnectionClosed) return { kind: 'stale' }
          // Gone or changed between the two: the next try says which.
          if (wait === undefined) return { kind: 'failed', error: e }
        }
      } else if (error instanceof ProtocolError && error.code === 'limited') {
        if (wait === undefined) return { kind: 'failed', error }
        wait = Math.min(LONGEST_MS, Math.max(wait, error.retryMs ?? 0))
      } else if (why !== 'stale') return { kind: 'failed', error }
    }
    if (signal.aborted) return { kind: 'stale' }
    if (wait === undefined) return { kind: 'restless' }
    await pause(wait)
    if (signal.aborted) return { kind: 'stale' }
  }
}
