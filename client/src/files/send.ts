// Files on their way to the daemon (ADR 0058): a token for each on the socket, then its bytes in pieces, one after the
// other, each with where it begins. The daemon says what it has, so a piece that was cut off is sent again. A piece is
// about two seconds of the way there, so Cancel is quick; one that takes too long is given up and sent again, smaller.

import { ProtocolError } from '@agentloft/sdk/client.ts'
import { UPLOAD_PIECE_MAX, type UploadPiece, type WireError } from '@agentloft/sdk/protocol.gen.ts'
import { why } from '../context.ts'
import type { LiveClient } from '../session/session.ts'

/** A file to upload, and the path it has among the others (`docs/a.md`). */
export interface Item {
  path: string
  file: File
}

/** One file of an upload that began: its place in the list there. */
export interface Job {
  index: number
  file: File
  replace: boolean
}

/** How each file ended: where it is, or why it is nowhere. */
export type Sent = { path: string } | { why: string }

/** How sending ended. */
export interface Sending {
  /** The files that are heard of. One that is not among them may be in its place all the same: its answer was cut off. What
   * `files.endUpload` answers is the last word. */
  sent: Map<number, Sent>
  /** Why nothing more could come of it: the disk is full, the daemon ended it or does not answer. Null: all were tried, or
   * `signal` ended it. */
  over: unknown
}

/** A file's size as the daemon is told: one of 4 GB and more has no number there, and is too big all the same. */
export const sizeOf = (file: File) => Math.min(file.size, 0xffff_ffff)

const FIRST_PIECE = 1 << 20
const LEAST_PIECE = 64 << 10
const PIECE_MS = 2000
/** A file up to this many bytes is a small one. Two files of any size go at once, and two more small ones: the terminals
 * keep the line, a small file waits for no big one, and with thousands of them it is the way there and back that takes the
 * time, not the bytes. */
const SMALL = LEAST_PIECE
/** A token that was asked for ahead is good for a minute: this old, another one is asked for. */
const TOKEN_MS = 30_000
/** How long one piece may take: past it the line is too slow for its size, or the way there is gone and nobody says so. The
 * daemon itself waits a minute. */
const PIECE_MOST_MS = 30_000
/** How often one piece is tried when the way there breaks. Where each try fails at once, they and the waits are half a
 * minute: the daemon gives up when nothing came for a minute. */
const TRIES = 7
/** How long a piece waits, in all, while the daemon has no place for it: that it says so is no failure of the way there. */
const BUSY_MS = 60_000

/** Said this often at most: every line drawn anew puts off what a terminal draws, and on a fast way there are hundreds of
 * pieces a second. */
const SAY_MS = 500

/** A token asked for ahead, and when. */
interface Ahead {
  token: Promise<string>
  at: number
}

/** What ends the whole upload, not one file of it. */
class Over extends Error {}

/** Sends the files, and says how each ended. `heard`: the bytes the daemon has, of all of them. When `signal` ends it, it
 * answers soon. */
export async function sendAll(client: LiveClient, upload: number, jobs: readonly Job[], signal: AbortSignal, heard: (sent: number) => void): Promise<Sending> {
  const ended = new Map<number, Sent>()
  let over: unknown = null
  const has = new Map<number, number>()
  const say = () => heard([...has.values()].reduce((all, n) => all + n, 0))
  let said = -SAY_MS
  const tell = (index: number, bytes: number) => {
    has.set(index, bytes)
    if (performance.now() - said < SAY_MS) return
    said = performance.now()
    say()
  }
  const speed = { piece: FIRST_PIECE }
  const big = jobs.filter(({ file }) => file.size > SMALL).toReversed()
  const small = jobs.filter(({ file }) => file.size <= SMALL).toReversed()
  // One that fails for all of them stops the other too.
  const stop = new AbortController()
  const any = AbortSignal.any([signal, stop.signal])
  const asked = ({ index, replace }: Job): Ahead => {
    const token = client.call('files.uploadFile', { upload, file: index, replace }).then((got) => got.token)
    // Heard when its turn comes, if it does.
    token.catch(() => {})
    return { token, at: performance.now() }
  }
  const work = async (next: () => Job | undefined) => {
    let after: { job: Job; ahead: Ahead } | undefined
    for (;;) {
      const ahead: Ahead | undefined = after?.ahead
      const job: Job | undefined = after?.job ?? next()
      after = undefined
      if (!job || any.aborted) return
      const { index, file } = job
      try {
        const token = await (ahead && performance.now() - ahead.at < TOKEN_MS ? ahead : asked(job)).token
        // The next one's is on its way meanwhile, so each small file is one way there and back, not two.
        const follows: Job | undefined = file.size <= SMALL ? next() : undefined
        if (follows) after = { job: follows, ahead: asked(follows) }
        ended.set(index, { path: await sendOne(token, file, speed, any, (n) => tell(index, n)) })
      } catch (e) {
        if (any.aborted) return
        if (e instanceof Over || (e instanceof ProtocolError && e.reason === 'ended')) {
          over = e
          return stop.abort()
        }
        ended.set(index, { why: why(e) })
        tell(index, file.size)
      }
    }
  }
  const either = () => big.pop() ?? small.pop()
  const works = [either, either, () => small.pop(), () => small.pop()]
  await Promise.all(works.map(work))
  say()
  return { sent: ended, over }
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true })
  })

async function sendOne(token: string, file: File, speed: { piece: number }, signal: AbortSignal, heard: (bytes: number) => void): Promise<string> {
  let at = 0
  let tries = 0
  let waited = 0
  for (;;) {
    signal.throwIfAborted()
    const body = file.slice(at, at + speed.piece)
    const began = performance.now()
    let got: Response | null = null
    const late = new AbortController()
    const timer = setTimeout(() => late.abort(), PIECE_MOST_MS)
    try {
      // `fetch` alone: a page's own XMLHttpRequest would hold the whole file.
      got = await fetch(`/u/${token}?at=${at}`, { method: 'PUT', body, signal: AbortSignal.any([signal, late.signal]), cache: 'no-store', priority: 'low' })
    } catch (e) {
      if (signal.aborted) throw e
      // The way there broke, or the file cannot be read (changed, moved away) since it was chosen.
      await file.slice(at, at + 1).arrayBuffer().catch(() => {
        throw new Error('it cannot be read any more')
      })
    } finally {
      clearTimeout(timer)
    }
    if (got?.status === 200) {
      const { received, path } = (await got.json()) as UploadPiece
      const took = performance.now() - began
      heard(received)
      if (path !== undefined) return path
      if (received <= at) throw new Error('it changed while it was read')
      at = received
      tries = 0
      waited = 0
      const fits = (speed.piece * PIECE_MS) / Math.max(took, 1)
      speed.piece = Math.round(Math.min(UPLOAD_PIECE_MAX, Math.max(LEAST_PIECE, Math.min(fits, speed.piece * 2))))
      continue
    }
    // Good for nothing any more: the window's connection went, the project was closed, or a minute passed.
    if (got?.status === 204) throw new Over('the upload ended')
    const said = got ? ((await got.json().catch(() => ({}))) as { error?: WireError; received?: number }) : {}
    // The daemon has other bytes than this window thought: an answer was lost.
    if (said.received !== undefined && said.received !== at) {
      at = said.received
      heard(at)
      continue
    }
    const { error } = said
    if (error && error.code !== 'limited') {
      if (error.reason === 'noSpace') throw new Over(error.message)
      throw new Error(error.message)
    }
    if (error) {
      const wait = error.retryMs ?? 1000
      if ((waited += wait) > BUSY_MS) throw new Over(error.message)
      await pause(wait, signal)
      continue
    }
    if (++tries >= TRIES) throw new Over('agentloft does not answer')
    // Too slow for its size, or never there.
    speed.piece = Math.max(LEAST_PIECE, speed.piece >> 1)
    await pause(500 * 2 ** (tries - 1), signal)
  }
}
