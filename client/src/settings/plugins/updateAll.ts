// Update all: what is new in each plugin is read first (staged, as one update is), then the person says yes once and each is
// updated by its own approval. One that cannot be read, is not allowed or fails stops no other.

import { why } from '../../context.ts'
import type { Confirm } from './Approve.tsx'
import type { PluginApi, PluginInfo, Staged } from './shapes.ts'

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
  why?: string
}

export type Step = 'reading' | 'ready' | 'updating' | 'done'

/** How many are fetched at once, and how many stay staged until the yes. The daemon keeps eight stages in all, ten minutes each: the
 * rest, and one kept too long, are fetched again when their turn comes, and must be what the person saw. */
const AT_ONCE = 2
export const KEEP = 4
export const KEEP_MS = 8 * 60_000

/** Whether it newly asks for something. */
export const asks = (r: UpdateRow): boolean => (r.staged?.permissions.length ?? 0) > 0

const commit = (s: Staged) => ('commit' in s.source ? s.source.commit : null)

/** Whether a plugin fetched again is the one the person was shown: its code, its manifest, and what it is new against. */
export function sameUpdate(a: Staged, b: Staged): boolean {
  return a.plugin.id === b.plugin.id && a.manifestHash === b.manifestHash && commit(a) === commit(b) && a.installed?.version === b.installed?.version && !b.downgrade && !b.oldData
}

export class UpdateRound {
  rows: readonly UpdateRow[]
  step: Step = 'reading'
  private gone = false
  private readonly kept = new Map<string, { staged: Staged; at: number }>()
  private readonly heard = new Set<() => void>()
  private readonly api: PluginApi
  private readonly confirm: Confirm
  private readonly now: () => number

  constructor(api: PluginApi, plugins: readonly PluginInfo[], confirm: Confirm, now: () => number = Date.now) {
    this.api = api
    this.confirm = confirm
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
      if (staged.downgrade || staged.oldData) {
        // A question of its own, which one yes for all cannot answer.
        this.drop(staged)
        change = { at: 'cannot', next, why: 'It has a question for you first. Use its own Update… button.' }
      } else {
        if (this.kept.size < KEEP) this.kept.set(id, { staged, at: this.now() })
        else this.drop(staged)
        change = { at: 'ready', next, staged, ...(staged.installed ? { was: staged.installed.version } : {}) }
      }
    } catch (e) {
      change = { at: 'cannot', why: why(e) }
    }
    const all = this.rows.map((r) => (r.id === id ? { ...r, ...change } : r))
    if (all.some((r) => r.at === 'reading')) return this.show(all)
    this.step = all.some((r) => r.at === 'ready') ? 'ready' : 'done'
    // All read: the ones that ask for more come first, where they are seen without scrolling.
    this.show([...all.filter(asks), ...all.filter((r) => !asks(r))])
  }

  /** The person's yes: each that could be read, one after the other. */
  async run(): Promise<void> {
    if (this.step !== 'ready') return
    this.step = 'updating'
    const todo = this.rows.filter((r) => r.at === 'ready')
    for (const r of todo) this.set(r.id, { at: 'waiting' })
    for (const [i, r] of todo.entries()) {
      if (this.gone) return
      this.set(r.id, { at: 'updating' })
      const change = await this.updateOne(r.id, r.staged!)
      if (i === todo.length - 1) this.step = 'done'
      this.set(r.id, change)
    }
  }

  private async updateOne(id: string, seen: Staged): Promise<Partial<UpdateRow>> {
    let staged: Staged | null = null
    try {
      staged = await this.take(id)
      if (!sameUpdate(seen, staged)) throw new Error('It changed after you looked at it. Check for updates again')
      // As for one update: in the desktop app the system asks about each, in main's own words, and nothing is approved without it.
      const approval = this.confirm ? await this.confirm({ kind: 'install', stage: staged.stage, manifestHash: staged.manifestHash }) : undefined
      if (approval === null) {
        this.drop(staged)
        return { at: 'not', why: 'You did not allow it.' }
      }
      const { plugin } = await this.api.approve({ stage: staged.stage, ...(approval ? { approval } : {}) })
      return { at: 'updated', next: plugin.version }
    } catch (e) {
      if (staged) this.drop(staged)
      return { at: 'not', why: why(e) }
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
