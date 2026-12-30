// Where the person was in each project's tab row, the latest first. A tab that closes gives way to the one they came from,
// and a window whose address names no tab opens on the one they left. Kept while Settings is open, and in this browser for the
// next start; a guest's only in the page.

import { latest, leaves } from './tabs.ts'
import { leafKey } from '@agentloft/sdk/layout.ts'
import type { Docked, Layout, Leaf, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { loadTrail, saveTrail } from './sizes.ts'

/** The most tabs remembered of a project. */
const MOST = 32

const trails = new Map<ProjectId, readonly string[]>()

/** The panes the person was on in `project`, by key, the latest first; some may be gone. */
export function trailOf(project: ProjectId, guest: boolean): readonly string[] {
  let t = trails.get(project)
  if (!t) trails.set(project, (t = guest ? [] : loadTrail(project)))
  return t
}

/** The person is on `leaf`. */
export function wentTo(project: ProjectId, leaf: Leaf, guest: boolean): void {
  const key = leafKey(leaf)
  const had = trailOf(project, guest)
  if (had[0] === key) return
  const next = [key, ...had.filter((k) => k !== key)].slice(0, MOST)
  trails.set(project, next)
  if (!guest) saveTrail(project, next)
}

/** The tab an address names. */
export interface Named {
  terminal?: number
  view?: number
  web?: number
  room?: number
  file?: number
}

function leafNamed(r: Named): Leaf | null {
  if (r.file !== undefined) return { file: r.file }
  if (r.room !== undefined) return { room: r.room }
  if (r.web !== undefined) return { page: r.web }
  if (r.view !== undefined) return { view: r.view }
  return r.terminal ?? null
}

function namedBy(l: Leaf): Named {
  if (typeof l === 'number') return { terminal: l }
  if ('view' in l) return { view: l.view }
  if ('page' in l) return { web: l.page }
  return 'room' in l ? { room: l.room } : { file: l.file }
}

/** What an address shows: the tab it names, while the layout holds it anywhere; else the one the person was on last. */
export function shownBy(asked: Named, l: Layout, trail: readonly string[]): Named {
  const leaf = leafNamed(asked)
  if (leaf !== null) {
    const key = leafKey(leaf)
    if ([...l.left, ...l.right, ...l.bottom, ...l.overlays].some((d) => dockedKey(d) === key) || inRow(l, leaf)) return asked
  }
  const back = latest(trail, l.main.flatMap(leaves))
  return back === null ? asked : namedBy(back)
}

const dockedKey = (d: Docked): string =>
  'terminal' in d ? `t${d.terminal}` : 'placement' in d ? `v${d.placement}` : 'page' in d ? `w${d.page}` : 'room' in d ? `r${d.room}` : `f${d.file}`

/** Whether the tab row holds `leaf`. */
export const inRow = (l: Layout, leaf: Leaf): boolean => l.main.some((t) => leaves(t).some((x) => leafKey(x) === leafKey(leaf)))

/** For tests: a page that just started. */
export const forgetTrails = (): void => trails.clear()
