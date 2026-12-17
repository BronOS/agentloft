// The first run (D12): the app never assumes a local daemon and never installs or starts one by itself. With no
// daemon answering, no login service of ours and no earlier choice, it shows the first-run page and waits for a click.
// The page's two verbs start agentloft one of two ways; the choice "only when I open the app" is remembered, so later
// launches start it the same way.

import { open, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ServiceStatus } from './daemon.ts'

export type How = 'login' | 'app'

/** A throwaway data folder (`AGENTLOFT_DATA_DIR`): `aloft service` installs no login item for one, so the app starts
 * agentloft for this session only, remembers nothing, and asks again at the next launch. */
export function throwaway(env: Record<string, string | undefined>): boolean {
  return !!env.AGENTLOFT_DATA_DIR
}

/** What a launch does when no daemon answers. */
export function onLaunch(status: ServiceStatus | null, remembered: How | null, scratch = false): 'service' | 'spawn' | 'ask' {
  if (scratch) return 'ask'
  if (status?.file === 'ours') return 'service'
  if (remembered === 'app') return 'spawn'
  return 'ask'
}

/** What the first-run page's choice does. A throwaway folder starts for this session only, whatever the page sent:
 * the login item is skipped, and saying so is the step list's first row. */
export function plan(how: How, scratch: boolean): { start: 'service' | 'spawn'; remember: boolean; skipLogin: boolean } {
  if (scratch) return { start: 'spawn', remember: false, skipLogin: true }
  return how === 'login' ? { start: 'service', remember: false, skipLogin: false } : { start: 'spawn', remember: true, skipLogin: false }
}

export const SKIPPED_LOGIN = 'Skipped: this data folder (AGENTLOFT_DATA_DIR) is a throwaway one, so agentloft runs for this session only'

const FILE = 'start.json'

export async function remembered(userData: string): Promise<How | null> {
  try {
    const v = JSON.parse(await readFile(join(userData, FILE), 'utf8')) as { how?: unknown }
    return v.how === 'app' || v.how === 'login' ? v.how : null
  } catch {
    return null
  }
}

export async function remember(userData: string, how: How): Promise<void> {
  await writeFile(join(userData, FILE), JSON.stringify({ how }) + '\n', { mode: 0o600 })
}

/** The last `n` bytes of a file: the daemon's log is never rotated, so it is never read whole. */
async function lastBytes(path: string, n: number): Promise<string> {
  const f = await open(path, 'r')
  try {
    const size = (await f.stat()).size
    const start = Math.max(0, size - n)
    const buf = Buffer.alloc(size - start)
    await f.read(buf, 0, buf.length, start)
    return buf.toString('utf8')
  } finally {
    await f.close()
  }
}

/** The failed step's text, with the end of the log when there is one, for "Show the log". */
export async function withLog(text: string, log: string, mac: boolean, service: boolean): Promise<string> {
  if (service && !mac) return `${text}\n\nThe log: journalctl --user -u agentloft`
  try {
    const tail = (await lastBytes(log, 64 * 1024)).split('\n').slice(-20).join('\n').trim()
    return tail ? `${text}\n\n${log}:\n${tail}` : text
  } catch {
    return text
  }
}
