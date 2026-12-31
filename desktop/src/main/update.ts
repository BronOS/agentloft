// The app was updated (Homebrew, a new .dmg), and this computer's daemon is still the one from before: it goes on in the
// background whatever happens to the app. The app asks before it restarts it, since programs in its tabs stop. A server
// the app installs on over SSH is as old: which of them may get this app's version, and whose turn it is to be asked about,
// is decided here too (ADR 0080).

import { stat } from 'node:fs/promises'
import type { Client } from '@agentloft/sdk/client.ts'
import { childEnv, type Env } from './environment.ts'
import { start, type Run, type ServiceStatus, type StartDeps } from './daemon.ts'
import { platformOf, type Has, type Platform, type SshSpec } from './ssh.ts'

/** `0.10.0-1a2b3c` as `[0, 10, 0]`; null for anything else. */
function numbers(release: string): number[] | null {
  const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?=[-+]|$)/.exec(release)
  return m && m.slice(1).map(Number)
}

/** Which of two releases has the higher version: above 0 when `a` does, 0 for two builds of one version; null when one of
 * them is no release. */
function compare(a: string | null, b: string | null): number | null {
  const [x, y] = [a === null ? null : numbers(a), b === null ? null : numbers(b)]
  if (!x || !y) return null
  const i = x.findIndex((n, k) => n !== y[k])
  return i < 0 ? 0 : x[i]! - y[i]!
}

/** Whether the daemon that runs is to be replaced by the app's own: another build, and not a newer version. One that is
 * no release (started from a build) is the person's own business. */
export function outdated(own: string | null, running: string | null): boolean {
  return own !== running && (compare(own, running) ?? -1) >= 0
}

/** Whether this names a release: a build from a checkout does not. */
export const isRelease = (release: string | undefined): release is string => release !== undefined && numbers(release) !== null

/** Whether a server runs an older version than this app is. Another build of the same version is as good: the packages for
 * servers are built apart from the app. */
export const older = (own: string | null, there: string | null): boolean => (compare(own, there) ?? 0) > 0

/** The version of a release as a person reads it: without its commit. */
const version = (release: string): string => numbers(release)!.join('.')

/** An update the app can bring to a server: which version is there, and which comes. */
export interface Offer {
  was: string
  comes: string
}

/** The update for a server that says `has` of itself: only over an older release, and only where this app can install.
 * `carried`: the systems this app has a package for. */
export function offerFor(own: string | null, has: Has | null, spec: SshSpec, carried: ReadonlySet<Platform>): Offer | null {
  if (!has) return null
  const { release, ...machine } = has
  if (!older(own, release)) return null
  const platform = platformOf({ ...machine, old: true }, spec)
  return typeof platform === 'string' && carried.has(platform) ? { was: version(release!), comes: version(own!) } : null
}

/** The server the app asks about by itself now, or null: one at a time, each once in a run of the app, and only while the
 * person has a window on it. */
export function nextToAsk(servers: readonly { origin: string; window: boolean; up: boolean; offer: Offer | null }[], asked: ReadonlySet<string>, busy: boolean): string | null {
  if (busy) return null
  return servers.find((s) => s.window && s.up && s.offer !== null && !asked.has(s.origin))?.origin ?? null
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
