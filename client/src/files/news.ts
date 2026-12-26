// The "new" mark on tabs: a file an agent opened while its tab was not on show in this window (the panels have their own:
// panelStore.ts). The tab on show stays, and so do the keys. A mark goes once its tab was shown. What a window has seen
// of a project outlives the screen that draws it (another project, Settings); nothing of it is stored.

import { filesOf, keyOf, leafKey, topOfFile } from '@agentloft/sdk/layout.ts'
import type { Layout } from '@agentloft/sdk/protocol.gen.ts'
import type { ClientView } from '@agentloft/sdk/view.ts'
import { currentMember, leaves } from '../main/tabs.ts'
import type { Files } from './names.ts'

/** How often an agent has opened each file it did. */
export type Opens = ReadonlyMap<number, number>

export const NO_NEWS: ReadonlySet<string> = new Set()

export const opensOf = (files: Files): Opens => new Map([...files.values()].flatMap((f) => (f.agentOpens ? [[f.id, f.agentOpens] as const] : [])))

/** The files an agent opened since. A daemon that restarted counts from nothing: that is no news. */
export const cameSince = (was: Opens, now: Opens): number[] => [...now].flatMap(([id, n]) => (was.get(id) === n ? [] : [id]))

/** What a window has seen of one project's files, and which it marks. */
export interface News {
  opens: Opens
  keys: ReadonlySet<string>
}

const kept = new WeakMap<object, Map<string, News>>()

/** A window's news by project; `owner` is what lives as long as the window's page: its session. */
export function newsOf(owner: object): Map<string, News> {
  const had = kept.get(owner)
  if (had) return had
  const made = new Map<string, News>()
  kept.set(owner, made)
  return made
}

/** The panes of the tab row a window draws now, by key. */
export function drawnIn(l: Layout, sel: Pick<ClientView, 'selected' | 'shown' | 'focused'>): Set<string> {
  const top = l.main.find((t) => keyOf(t) === sel.selected)
  const drawn = top?.kind === 'group' ? currentMember(top, sel) : top
  return new Set(drawn ? leaves(drawn).map(leafKey) : [])
}

/** The marks after `came`: none for what is drawn, gone, or out of the tab row. The same set when nothing changed. */
export function nextNews(had: ReadonlySet<string>, came: readonly number[], files: Files, l: Layout, drawn: ReadonlySet<string>): ReadonlySet<string> {
  const elsewhere = new Set([...l.left, ...l.bottom, ...l.right, ...l.overlays].flatMap(filesOf))
  const next = [...files.keys()].filter((id) => {
    const key = `f${id}`
    // The file is told of before the layout that holds it.
    return (had.has(key) || came.includes(id)) && !drawn.has(key) && (topOfFile(l, id) !== null || !elsewhere.has(id))
  })
  return next.length === had.size && next.every((id) => had.has(`f${id}`)) ? had : new Set(next.map((id) => `f${id}`))
}
