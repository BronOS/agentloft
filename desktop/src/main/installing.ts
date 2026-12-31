// One install on a server, as the app's page sees it: the question first, then the steps. The connection does the work
// (tunnels.ts), the packages come from packages.ts.

import type { Packages } from './packages.ts'
import { hostOf, nameIn, PLATFORM_NAMES, platformOf, type SshSpec, type Wrong } from './ssh.ts'
import type { Ask, Installer } from './tunnels.ts'
import { isRelease, older, type Offer } from './update.ts'

export type InstallStep = 'download' | 'copy' | 'start' | 'signin'

/** What the page is told: which steps there are, how each goes, and how it ended: what went wrong, or for whom it stops at
 * logout. The end is told here too, since the answer to the page's own call may overtake what was sent before it. */
export type Progress =
  | { step: 'begin'; host: string; old: boolean; steps: InstallStep[]; kind: string }
  | { step: InstallStep; state: 'busy' | 'done'; got?: number; of?: number }
  | { step: 'end'; wrong: Wrong | null; stops: string | null }

/** That a server ends programs at logout, not told yet because the install then failed: the next try finds agentloft
 * there and would not learn it. */
const untold = new Map<string, string>()

/** How often the page hears of bytes. */
const EVERY_MS = 100

/** `own`: this app's release. `update`: the person has said yes to it already. */
export function installing(d: { spec: SshSpec; ask: Ask; packages: Packages; tell: (p: Progress) => void; own?: string | null; update?: Offer }) {
  const host = hostOf(d.spec.to)
  let current: InstallStep | null = null
  let stops: string | null = null
  /** The person was asked for sudo's password, and said not now. */
  let later = false
  let last = 0

  const go = (step: InstallStep) => {
    if (current) d.tell({ step: current, state: 'done' })
    current = step
    d.tell({ step, state: 'busy' })
  }
  const count = (step: InstallStep) => (got: number, of: number) => {
    if (got !== of && Date.now() - last < EVERY_MS) return
    last = Date.now()
    d.tell({ step, state: 'busy', got, of })
  }

  const installer: Installer = {
    async offer(bare, gone) {
      if (d.update) {
        if (!isRelease(bare.release)) return { text: `The agentloft on ${host} is not a release, so this app does not replace it. Nothing was changed there.`, asks: true }
        // Somebody else has brought it meanwhile.
        if (!older(d.own ?? null, bare.release)) return 'current'
      }
      const platform = platformOf(bare, d.spec)
      if (typeof platform !== 'string') return platform
      const kind = PLATFORM_NAMES[platform]
      if (!(await d.packages.has(platform))) return { text: `${bare.old ? `The agentloft on ${host} is older than this app` : `${host} has no agentloft`}, and this app was built without a package for ${kind}.`, field: 'to', asks: true }
      if (!d.update && (await d.ask({ kind: 'install', host, old: bare.old }, false, gone)) === null) return null
      let found = await d.packages.here(platform)
      if (gone.aborted) return null
      d.tell({ step: 'begin', host, old: bare.old, kind, steps: [...(found ? [] : ['download' as const]), 'copy', 'start', 'signin'] })
      if (!found) {
        go('download')
        const got = await d.packages.download(platform, gone, count('download'))
        if (gone.aborted) return null
        if ('failed' in got) return { title: 'The download failed', text: `This computer needs the internet for it once; ${host} does not. Nothing was changed there.`, step: 'download', detail: got.failed }
        found = got
      }
      go('copy')
      return found
    },
    copying: count('copy'),
    copied: () => go('start'),
    async sudo(user, again, gone) {
      if (!again) d.tell({ step: 'start', state: 'done' })
      // Until it is settled: the connection may end first.
      stops = nameIn(user)
      const typed = await d.ask({ kind: 'sudo', host, user }, again, gone)
      later = typed === null && !gone.aborted
      return typed
    },
    stops: (user) => (stops = later || user === null ? null : nameIn(user)),
    started: () => go('signin'),
  }

  return {
    installer,
    /** The connection came to its end. `stay`: the page stays, to say that it stops at logout. */
    end(said: Wrong | null): { wrong: Wrong | null; stay: boolean } {
      if (stops === null && !said) stops = untold.get(d.spec.to) ?? null
      if (stops !== null) untold.set(d.spec.to, stops)
      if (!said) untold.delete(d.spec.to)
      if (!current && !(stops !== null && !said)) return { wrong: said, stay: false }
      const wrong = said && !said.cancelled ? { ...said, ...(said.step ?? current ? { step: said.step ?? current! } : {}) } : said
      if (!wrong && current) d.tell({ step: current, state: 'done' })
      d.tell({ step: 'end', wrong, stops })
      return { wrong, stay: !wrong && stops !== null }
    },
  }
}
