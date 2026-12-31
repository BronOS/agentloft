// Update all: what is new in each plugin is read first (staged, as one update is), then the person says yes once (in the desktop
// app once more, to the system: ADR 0081) and each is updated by its own approval. One that cannot be read, is not allowed or
// fails stops no other.

import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import { why } from '../../context.ts'
import type { Confirm } from './Approve.tsx'
import type { PluginApi, PluginInfo, PluginSource, Staged } from './shapes.ts'

export interface UpdateRow {
  id: string
  name: string
  icon?: string | undefined
  /** The version installed, and the new one: the index's word until its own manifest is read. */
  was: string
  next: string
  /** `cannot`: not offered, `why` says it. `not`: tried, and not updated. */
  at: 'reading' | 'ready' | 'cannot' | 'waiting' | 'updating' | 'updated' | 'not'
  /** What the person sees and says yes to. */
  staged?: Staged
  why?: string | undefined
  /** At the end, for one not updated: the version the daemon says is installed, `null` for none; absent when it did not say, or
   * may still be at it. */
  now?: string | null
  /** The daemon was asked to install it and did not answer (in time): it may have, or still be at it. */
  unsure?: boolean
}

export type Step = 'reading' | 'ready' | 'asking' | 'updating' | 'done'

/** The desktop app's one question for all of them: it reads each for itself, asks once, then gives each its approval. */
export interface System {
  see(stage: string): Promise<boolean>
  ask(all: { stage: string; manifestHash: string }[]): Promise<boolean>
  approve(one: { stage: string; manifestHash: string }): Promise<string>
}

/** How many are fetched at once, and how many stay staged until the yes. The daemon keeps eight stages in all, ten minutes each: the
 * rest, and one kept too long, are fetched again when their turn comes, and must be what the person saw. */
const AT_ONCE = 2
export const KEEP = 4
export const KEEP_MS = 8 * 60_000

/** Whether it newly asks for something. */
export const asks = (r: UpdateRow): boolean => (r.staged?.permissions.length ?? 0) > 0

const commit = (s: PluginSource | undefined) => (s && 'commit' in s ? s.commit : null)
/** Whether a call failed without the daemon's word on what became of it. */
const unanswered = (e: unknown): boolean => e instanceof ConnectionClosed || (e instanceof ProtocolError && e.code === 'timeout')
const same = (s: Staged) => JSON.stringify({ ...s, stage: '' })
const named = (s: Staged) => ({ stage: s.stage, manifestHash: s.manifestHash })

/** Whether a plugin fetched again is the one the person was shown: its commit, its manifest, what it is new against. The desktop
 * app compares the same way, and takes one that differs for an attack. */
export const sameUpdate = (a: Staged, b: Staged): boolean => same(a) === same(b)

export class UpdateRound {
  rows: readonly UpdateRow[]
  step: Step = 'reading'
  private gone = false
  private readonly kept = new Map<string, { staged: Staged; at: number }>()
  private readonly heard = new Set<() => void>()
  private readonly api: PluginApi
  private readonly confirm: Confirm
  private readonly system: System | null
  private readonly now: () => number

  /** `confirm`: an older desktop app's question about each; not used with `system`. */
  constructor(api: PluginApi, plugins: readonly PluginInfo[], confirm: Confirm, system: System | null = null, now: () => number = Date.now) {
    this.api = api
    this.confirm = confirm
    this.system = system
    this.now = now
    this.rows = plugins.flatMap((p) => (p.update ? [{ id: p.id, name: p.name, icon: p.icon, was: p.version, next: p.update.version, at: 'reading' as const }] : []))
  }

  readonly subscribe = (f: () => void): (() => void) => {
    this.heard.add(f)
    return () => this.heard.delete(f)
  }
  readonly shown = (): readonly UpdateRow[] => this.rows

  /** Every change makes new rows, so a step is set before the row that shows it. */
  private set(id: string, change: Partial<UpdateRow>) {
    this.show(this.rows.map((r) => (r.id === id ? { ...r, ...change } : r)))
  }

  private show(rows: readonly UpdateRow[]) {
    this.rows = rows
    for (const f of this.heard) f()
  }

  private stage(id: string): Promise<Staged> {
    return this.api.stage({ kind: 'update', plugin: id })
  }

  private drop(staged: Staged) {
    void this.api.discard(staged.stage).catch(() => {})
  }

  /** Reads what is new in each. Nothing is installed by it. */
  async read(): Promise<void> {
    const todo = this.rows.map((r) => r.id)
    const next = async () => {
      for (let id = todo.shift(); id !== undefined && !this.gone; id = todo.shift()) await this.readOne(id)
    }
    await Promise.all(Array.from({ length: AT_ONCE }, next))
  }

  private async readOne(id: string) {
    let change: Partial<UpdateRow>
    try {
      const staged = await this.stage(id)
      if (this.gone) return this.drop(staged)
      const next = staged.plugin.version
      // Taken off by another client meanwhile: this would be a new install, which has choices of its own.
      if (!staged.installed) {
        this.drop(staged)
        throw new Error('It is not installed any more')
      }
      const alone = staged.downgrade || !!staged.takes?.length || staged.oldData !== undefined || (this.system !== null && !(await this.seen(staged)))
      if (this.gone) return this.drop(staged)
      if (alone) {
        // A question of its own, which one yes for all cannot answer.
        this.drop(staged)
        change = { at: 'cannot', next, why: 'It has a question for you first. Use its own Update… button.' }
      } else {
        if (this.kept.size < KEEP) this.kept.set(id, { staged, at: this.now() })
        else this.drop(staged)
        change = { at: 'ready', next, staged, was: staged.installed.version }
      }
    } catch (e) {
      change = { at: 'cannot', why: why(e) }
    }
    const all = this.rows.map((r) => (r.id === id ? { ...r, ...change } : r))
    if (all.some((r) => r.at === 'reading')) return this.show(all)
    if (!all.some((r) => r.at === 'ready')) return this.finish(all)
    this.step = 'ready'
    // All read: the ones that ask for more come first, where they are seen without scrolling.
    this.show([...all.filter(asks), ...all.filter((r) => !asks(r))])
  }

  private async seen(staged: Staged): Promise<boolean> {
    try {
      return await this.system!.see(staged.stage)
    } catch (e) {
      this.drop(staged)
      throw e
    }
  }

  /** The person's yes: each that could be read, one after the other. */
  async run(): Promise<void> {
    if (this.step !== 'ready') return
    const todo = this.rows.filter((r) => r.at === 'ready')
    const all = (change: Partial<UpdateRow>) => this.show(this.rows.map((r) => (r.at === 'ready' ? { ...r, ...change } : r)))
    if (this.system) {
      this.step = 'asking'
      all({})
      let yes: boolean
      try {
        yes = await this.system.ask(todo.map((r) => named(r.staged!)))
      } catch (e) {
        return this.finish(this.rows.map((r) => (r.at === 'ready' ? { ...r, at: 'not', why: why(e) } : r)))
      }
      if (this.gone) return
      if (!yes) {
        // As for one update: a no leaves the dialog as it was.
        this.step = 'ready'
        return all({})
      }
    }
    this.step = 'updating'
    all({ at: 'waiting' })
    for (const r of todo) {
      if (this.gone) return
      this.set(r.id, { at: 'updating' })
      this.set(r.id, await this.updateOne(r.id, r.staged!))
    }
    await this.finish(this.rows)
  }

  /** The end: what is installed now is the daemon's word, since another window may have updated one, or the daemon gone on after the
   * connection closed. Only what this round asked for, and at its very commit, is its own update. */
  private async finish(rows: readonly UpdateRow[]) {
    if (rows.some((r) => r.at !== 'updated')) {
      try {
        const installed = new Map((await this.api.list()).plugins.map((p) => [p.id, p]))
        rows = rows.map((r) => {
          if (r.at === 'updated') return r
          const p = installed.get(r.id)
          const now = p?.version ?? null
          if (r.unsure && now === r.next && commit(p?.source) !== null && commit(p?.source) === commit(r.staged?.source)) return { ...r, at: 'updated', why: undefined }
          return now === r.was && r.unsure ? r : { ...r, now }
        })
      } catch {
        // No answer: the rows say that it is not known.
      }
    }
    this.step = 'done'
    // New rows in any case: they are what shows the step.
    this.show([...rows])
  }

  private async updateOne(id: string, seen: Staged): Promise<Partial<UpdateRow>> {
    let staged: Staged | null = null
    let sent = false
    try {
      staged = await this.take(id)
      if (!sameUpdate(seen, staged)) throw new Error('It changed after you looked at it. Check for updates again')
      const approval = this.system
        ? await this.system.approve(named(staged))
        : // As for one update: the system asks, in main's own words, and nothing is approved without it.
          this.confirm ? await this.confirm({ kind: 'install', stage: staged.stage, manifestHash: staged.manifestHash }) : undefined
      if (approval === null) {
        this.drop(staged)
        return { at: 'not', why: 'You did not allow it.' }
      }
      sent = true
      const { plugin } = await this.api.approve({ stage: staged.stage, ...(approval ? { approval } : {}) })
      return { at: 'updated', next: plugin.version }
    } catch (e) {
      if (staged) this.drop(staged)
      return { at: 'not', why: why(e), unsure: sent && unanswered(e) }
    }
  }

  /** The stage kept for it, or a new one. */
  private async take(id: string): Promise<Staged> {
    const kept = this.kept.get(id)
    this.kept.delete(id)
    if (kept && this.now() - kept.at < KEEP_MS) return kept.staged
    if (kept) this.drop(kept.staged)
    return this.stage(id)
  }

  /** The dialog closed: what still waits is let go. */
  leave() {
    this.gone = true
    for (const { staged } of this.kept.values()) this.drop(staged)
    this.kept.clear()
  }
}
