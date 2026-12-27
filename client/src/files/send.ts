// Files on their way to the daemon (ADR 0058): a token for each on the socket, then its bytes in pieces, one after the
// other, each with where it begins. The daemon says what it has, so a piece that was cut off is sent again. A piece is
// about two seconds of the way there: over a slow line it still ends inside the daemon's 30 s, and Cancel is quick.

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

const FIRST_PIECE = 1 << 20
const LEAST_PIECE = 64 << 10
const PIECE_MS = 2000
/** Two at once: a small file does not wait for a big one, and the terminals keep the line. */
const AT_ONCE = 2
/** How often one piece is tried when the way there breaks. With the waits, about half a minute: the daemon gives up after
 * one. */
const TRIES = 7

/** Said this often at most: every line drawn anew puts off what a terminal draws, and on a fast way there are hundreds of
 * pieces a second. */
const SAY_MS = 500

/** What ends the whole upload, not one file of it. */
class Over extends Error {}

/** Sends the files, and says how each ended. `heard`: the bytes the daemon has, of all of them. Rejects when nothing more
 * can come of it: the connection is gone, the disk is full, the daemon ended it. When `signal` ends it, it answers soon,
 * and what is not said to be in its place is not. */
export async function sendAll(client: LiveClient, upload: number, jobs: readonly Job[], signal: AbortSignal, heard: (sent: number) => void): Promise<Map<number, Sent>> {
  const ended = new Map<number, Sent>()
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
  const queue = [...jobs]
  // One that fails for all of them stops the other too.
  const stop = new AbortController()
  const any = AbortSignal.any([signal, stop.signal])
  const work = async () => {
    for (let job = queue.shift(); job && !any.aborted; job = queue.shift()) {
      const { index, file, replace } = job
      try {
        const { token } = await client.call('files.uploadFile', { upload, file: index, replace })
        ended.set(index, { path: await sendOne(token, file, speed, any, (n) => tell(index, n)) })
      } catch (e) {
        if (any.aborted) return
        if (e instanceof Over || (e instanceof ProtocolError && e.reason === 'ended')) {
          stop.abort()
          throw e
        }
        ended.set(index, { why: why(e) })
        tell(index, file.size)
      }
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, work))
  say()
  return ended
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true })
  })

async function sendOne(token: string, file: File, speed: { piece: number }, signal: AbortSignal, heard: (bytes: number) => void): Promise<string> {
  let at = 0
  let tries = 0
  for (;;) {
    signal.throwIfAborted()
    const body = file.slice(at, at + speed.piece)
    const began = performance.now()
    let got: Response | null = null
    try {
      // `fetch` alone: a page's own XMLHttpRequest would hold the whole file.
      got = await fetch(`/u/${token}?at=${at}`, { method: 'PUT', body, signal, cache: 'no-store', priority: 'low' })
    } catch (e) {
      if (signal.aborted) throw e
      // The way there broke, or the file cannot be read (changed, moved away) since it was chosen.
      await file.slice(at, at + 1).arrayBuffer().catch(() => {
        throw new Error('it cannot be read any more')
      })
    }
    if (got?.status === 200) {
      const { received, path } = (await got.json()) as UploadPiece
      const took = performance.now() - began
      heard(received)
      if (path !== undefined) return path
      if (received <= at) throw new Error('it changed while it was read')
      at = received
      tries = 0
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
    if (++tries >= TRIES) throw new Over(error?.message ?? 'agentloft does not answer')
    // Too slow for its size, or never there.
    if (!error) speed.piece = Math.max(LEAST_PIECE, speed.piece >> 1)
    await pause(error?.retryMs ?? 500 * 2 ** (tries - 1), signal)
  }
}
