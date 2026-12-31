// One question for all the plugins of one "Update all" (ADR 0081). The page names stages; what each is, main reads from the
// daemon itself while it is staged. The person's yes is kept here, for that window alone: it is good once for each update
// that was shown, in that order, for a few minutes. Each is still installed by an approval of its own, which the daemon
// mints for one stage and one manifest.

import type { Approve, Staged } from '@agentloft/sdk/protocol.gen.ts'
import { fitsTogether, inOrder, updateWords, type Words } from './confirm.ts'

/** A stage as the page names it. */
export interface Named {
  stage: string
  manifestHash: string
}

/** How long a yes is good for: fetching a plugin again and stopping its old version take their time. */
export const YES_MS = 5 * 60_000
/** How long the daemon's approval for one lasts (`LIFETIME_MS`, daemon/src/auth/approvals.rs): none outlives the yes. */
export const APPROVAL_MS = 30_000

/** How long main remembers what it read for a question that never came: a person may leave the page's dialog open. */
export const SEEN_MS = 60 * 60_000

export interface Daemon {
  /** `plugin.staged`. */
  staged(stage: string): Promise<Staged>
  /** `access.approve`. */
  approve(what: Approve): Promise<string>
}

interface Window {
  /** By the plugin's id: what main read last of each. */
  seen: Map<string, Staged>
  yes: { left: string[]; from: number } | null
  /** Counts the questions and the approvals asked for: one that began meanwhile ends what the one before it held. */
  turn: number
  /** Lets go of all this, some time after the last of it came. */
  end?: ReturnType<typeof setTimeout>
}

/** All that the daemon says of an update but its stage's id: its commit, its manifest, what is installed, what is new. */
const same = (s: Staged): string => JSON.stringify({ ...s, stage: '' })

const refused = () => new Error('You were not asked about this update, or too long ago. Use its own Update… button')

export function updates(daemon: Daemon, now: () => number = Date.now) {
  const windows = new Map<number, Window>()
  const of = (id: number): Window => {
    const w = windows.get(id) ?? { seen: new Map(), yes: null, turn: 0 }
    windows.set(id, w)
    return w
  }
  const keep = (w: Window) => {
    clearTimeout(w.end)
    w.end = setTimeout(() => {
      w.seen.clear()
      w.yes = null
    }, SEEN_MS)
    w.end.unref()
  }
  /** Takes the window's yes, so that nobody else has it while something is waited for. `still`: the window is there, shows
   * the same page and has asked for nothing else since. */
  const take = (id: number) => {
    const w = of(id)
    const { yes } = w
    const turn = ++w.turn
    w.yes = null
    return { w, yes, still: () => windows.get(id) === w && w.turn === turn }
  }
  return {
    /** Reads one while it is staged. False: it cannot be asked about with others, and needs its own question. */
    async see(window: number, stage: string): Promise<boolean> {
      const w = of(window)
      const staged = await daemon.staged(stage)
      if (staged.stage !== stage || !fitsTogether(staged)) return false
      // The window may have gone meanwhile: nothing is kept for it.
      if (windows.get(window) !== w) return false
      w.seen.set(staged.plugin.id, staged)
      keep(w)
      return true
    },
    /** Asks about them all, in several questions when one cannot show all that is new. One no is a no to all. */
    async ask(window: number, named: readonly Named[], question: (words: Words) => Promise<boolean>): Promise<boolean> {
      const { w, still } = take(window)
      const read = new Map([...w.seen.values()].map((s) => [s.stage, s]))
      const all = named.map((n) => {
        const s = read.get(n.stage)
        if (!s || s.manifestHash !== n.manifestHash) throw new Error('agentloft did not read these updates')
        read.delete(n.stage)
        return s
      })
      const questions = updateWords(all)
      if (!questions) throw new Error('these updates cannot be asked about together')
      for (const words of questions) if (!(await question(words)) || !still()) return false
      w.yes = { left: inOrder(all).map(same), from: now() }
      // After a no the page may ask again; after a yes it reads them anew.
      w.seen.clear()
      keep(w)
      return true
    },
    /** The daemon's approval for the next one the person said yes to, in the order they were shown. Anything else ends the
     * whole yes: one that was not shown, came before, is asked for twice or at once with another, or cannot be read. */
    async approve(window: number, named: Named): Promise<string> {
      const { w, yes, still } = take(window)
      const good = () => yes !== null && still() && now() >= yes.from && now() + APPROVAL_MS <= yes.from + YES_MS
      if (!yes || !good()) throw refused()
      const staged = await daemon.staged(named.stage)
      const at = staged.stage === named.stage && staged.manifestHash === named.manifestHash ? yes.left.indexOf(same(staged)) : -1
      if (at < 0 || !good()) throw refused()
      const approval = await daemon.approve({ kind: 'install', stage: staged.stage, manifestHash: staged.manifestHash })
      // Not handed over when the window went meanwhile: it ends unused.
      if (!good()) throw refused()
      // The ones before it were passed over: their yes is gone too.
      w.yes = { ...yes, left: yes.left.slice(at + 1) }
      return approval
    },
    /** The window closed, or shows another page. */
    forget(window: number): void {
      clearTimeout(windows.get(window)?.end)
      windows.delete(window)
    },
  }
}
