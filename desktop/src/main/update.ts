// The app was updated (Homebrew, a new .dmg), and this computer's daemon is still the one from before: it goes on in the
// background whatever happens to the app. The app asks before it restarts it, since programs in its tabs stop.

import { stat } from 'node:fs/promises'
import type { Client } from '@agentloft/sdk/client.ts'
import { childEnv, type Env } from './environment.ts'
import { start, type Run, type ServiceStatus, type StartDeps } from './daemon.ts'

/** `0.10.0-1a2b3c` as `[0, 10, 0]`; null for anything else. */
function numbers(release: string): number[] | null {
  const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?=[-+]|$)/.exec(release)
  return m && m.slice(1).map(Number)
}

/** Whether the daemon that runs is to be replaced by the app's own: another build, and not a newer version. One that is
 * no release (started from a build) is the person's own business. */
export function outdated(own: string | null, running: string | null): boolean {
  if (own === null || running === null || own === running) return false
  const [a, b] = [numbers(own), numbers(running)]
  if (!a || !b) return false
  const i = a.findIndex((n, k) => n !== b[k])
  return i < 0 || a[i]! > b[i]!
}

export const UPDATE = {
  message: 'Restart agentloft to finish the update?',
  detail: 'The app is new, but the agentloft running in the background is still the one from before.\n\nPrograms running in its tabs stop. Your tabs come back, and agents resume.',
  yes: 'Restart',
  no: 'Later',
}

/** Replaces the daemon that runs; null, or why it did not work. The login service goes back to the earlier one itself. */
export async function replace(client: Client, status: ServiceStatus | null, d: StartDeps & { run: Run }): Promise<string | null> {
  if (status?.file === 'ours') {
    client.close()
    const out = await d.run(d.aloft, ['service', 'install', '--restart'], childEnv(d.env), 150_000)
    return out.code === 0 ? null : out.stderr.trim().replace(/^aloft: /, '') || 'aloft did not say why.'
  }
  await client.call('daemon.stop', {}).catch(() => {})
  client.close()
  const there = () => stat(d.socket).then(() => true, () => false)
  for (let i = 0; i < 80 && (await there()); i++) await new Promise((r) => setTimeout(r, 250))
  const r = await start('spawn', d)
  return 'port' in r ? null : r.failed
}
