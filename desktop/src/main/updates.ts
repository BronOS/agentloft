// One question for all the plugins of one "Update all" (ADR 0081). The page names stages; what each is, main reads from the
// daemon itself while it is staged. The person's yes is kept here, for that window alone: it is good once for each update
// that was shown, in that order, for a few minutes. Each is still installed by an approval of its own, which the daemon
// mints for one stage and one manifest.

import type { Approve, Staged } from '@agentloft/sdk/protocol.gen.ts'
import { fitsTogether, updateWords, type Words } from './confirm.ts'

/** A stage as the page names it. */
export interface Named {
  stage: string
  manifestHash: string
}

/** How long a yes is good for: fetching a plugin again and stopping its old version take their time. */
export const YES_MS = 5 * 60_000
/** The most updates main remembers of one window; the oldest go. */
export const MAX_SEEN = 64

export interface Daemon {
  /** `plugin.staged`. */
  staged(stage: string): Promise<Staged>
  /** `access.approve`. */
  approve(what: Approve): Promise<string>
}

interface Window {
  seen: Map<string, Staged>
  yes: { left: string[]; from: number } | null
}

/** All that the daemon says of an update but its stage's id: its commit, its manifest, what is installed, what is new. */
const same = (s: Staged): string => JSON.stringify({ ...s, stage: '' })

export function updates(daemon: Daemon, now: () => number = Date.now) {
  const windows = new Map<number, Window>()
  const of = (id: number): Window => {
    const w = windows.get(id) ?? { seen: new Map(), yes: null }
    windows.set(id, w)
    return w
  }
  return {
    /** Reads one while it is staged. False: it cannot be asked about with others, and needs its own question. */
    async see(window: number, stage: string): Promise<boolean> {
      const w = of(window)
      const staged = await daemon.staged(stage)
      if (staged.stage !== stage || !fitsTogether(staged)) return false
      w.seen.set(stage, staged)
      for (const old of w.seen.keys()) if (w.seen.size > MAX_SEEN) w.seen.delete(old)
      return true
    },
    /** Asks about them all, in several questions when one cannot show all that is new. One no is a no to all. */
    async ask(window: number, named: readonly Named[], question: (words: Words) => Promise<boolean>): Promise<boolean> {
      const w = of(window)
      w.yes = null
      const all = named.map((n) => {
        const s = w.seen.get(n.stage)
        if (!s || s.manifestHash !== n.manifestHash) throw new Error('agentloft did not read these updates')
        return s
      })
      if (new Set(all.map((s) => s.plugin.id)).size !== all.length) throw new Error('a plugin is named twice')
      const questions = updateWords(all)
      if (!questions) throw new Error('these updates cannot be asked about together')
      for (const words of questions) if (!(await question(words))) return false
      w.yes = { left: all.map(same), from: now() }
      return true
    },
    /** The daemon's approval for the next one the person said yes to. One that was not shown, came before or is asked for
     * twice ends the whole yes. */
    async approve(window: number, named: Named): Promise<string> {
      const w = of(window)
      const staged = await daemon.staged(named.stage)
      // The window may have gone, or shown another page, meanwhile.
      const yes = windows.get(window) === w ? w.yes : null
      const gone = yes ? now() - yes.from : 0
      const at = yes && gone >= 0 && gone <= YES_MS && staged.stage === named.stage && staged.manifestHash === named.manifestHash ? yes.left.indexOf(same(staged)) : -1
      if (!yes || at < 0) {
        w.yes = null
        throw new Error('You were not asked about this update, or too long ago. Use its own Update… button')
      }
      // The ones before it were passed over: their yes is gone too.
      yes.left = yes.left.slice(at + 1)
      return daemon.approve({ kind: 'install', stage: staged.stage, manifestHash: staged.manifestHash })
    },
    /** The window closed, or shows another page. */
    forget(window: number): void {
      windows.delete(window)
    },
  }
}
