// The first run (D12): the app never assumes a local daemon and never installs or starts one by itself. With no
// daemon answering, no login service of ours and no earlier choice, it shows the first-run page and waits for a click.
// The page's two verbs start agentloft one of two ways; the choice "only when I open the app" is remembered, so later
// launches start it the same way.

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ServiceStatus } from './daemon.ts'

export type How = 'login' | 'app'

/** What a launch does when no daemon answers. */
export function onLaunch(status: ServiceStatus | null, remembered: How | null): 'service' | 'spawn' | 'ask' {
  if (status?.file === 'ours') return 'service'
  if (remembered === 'app') return 'spawn'
  return 'ask'
}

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

/** The failed step's text, with the end of the log when there is one, for "Show the log". */
export async function withLog(text: string, log: string, mac: boolean, service: boolean): Promise<string> {
  if (service && !mac) return `${text}\n\nThe log: journalctl --user -u agentloft`
  try {
    const tail = (await readFile(log, 'utf8')).split('\n').slice(-20).join('\n').trim()
    return tail ? `${text}\n\n${log}:\n${tail}` : text
  } catch {
    return text
  }
}
