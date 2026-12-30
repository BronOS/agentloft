// The app's own log, beside the daemon's: how the windows draw (a lost WebGL context, a process of Chromium's that
// ended). Only fixed words and numbers come into it, never what a page or a terminal shows.

import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDrawingLine } from '@agentloft/sdk/drawing.ts'

/** Past this the log starts again, the one before kept as `app.log.1`. */
const MAX_BYTES = 256 * 1024
/** Lines a minute at most: a page that says one over and over does not write all day. */
const MAX_A_MINUTE = 30

export const appLogFile = (daemonLog: string): string => join(dirname(daemonLog), 'app.log')

export interface AppLog {
  /** A console line of a window's page; kept only when it is one of the client's own about drawing. */
  said(window: number, message: string, topFrame: boolean): void
  /** One of Chromium's processes ended. */
  gone(what: string, reason: string, code: number): void
  /** Done once everything given so far is written. */
  settled(): Promise<void>
}

export function appLog(file: string, now: () => Date = () => new Date()): AppLog {
  let queue = Promise.resolve()
  let minute = -1
  let lines = 0
  const write = (text: string) => {
    const at = now()
    const m = Math.floor(at.getTime() / 60_000)
    if (m !== minute) [minute, lines] = [m, 0]
    if (++lines > MAX_A_MINUTE) return
    queue = queue
      .then(async () => {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 })
        const size = await stat(file).then((s) => s.size, () => 0)
        if (size > MAX_BYTES) await rename(file, `${file}.1`)
        await appendFile(file, `${at.toISOString()} ${text}\n`, { mode: 0o600 })
      })
      // A full disk or a folder that is not ours: the app goes on without its log.
      .catch(() => {})
  }
  const word = (s: string) => s.replace(/[^\w .-]/g, '').slice(0, 40)
  return {
    said(window, message, topFrame) {
      if (topFrame && isDrawingLine(message)) write(`window ${window}: ${message}`)
    },
    gone: (what, reason, code) => write(`process gone: ${word(what)}, ${word(reason)}, code ${code}`),
    settled: () => queue,
  }
}
