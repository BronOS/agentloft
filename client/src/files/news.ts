// The "new" mark on tabs: a file an agent opened, or went to another line of, while its tab was not on show in this window
// (the panels have their own: panelStore.ts). The tab on show stays, and so do the keys. A mark goes once its tab was
// shown; which ones there are is this window's own, and nothing of it is kept.

import { filesOf, keyOf, leafKey, topOfFile } from '@agentloft/sdk/layout.ts'
import type { Layout } from '@agentloft/sdk/protocol.gen.ts'
import type { ClientView } from '@agentloft/sdk/view.ts'
import { currentMember, leaves } from '../main/tabs.ts'
import type { Files } from './names.ts'

/** Where in each file an agent opened it is now. */
export type Places = ReadonlyMap<number, string>

export const NO_NEWS: ReadonlySet<string> = new Set()

export function placesOf(files: Files): Places {
  return new Map([...files.values()].flatMap((f) => (f.openedBy == null ? [] : [[f.id, `${f.generation}/${f.line ?? ''}`] as const])))
}

/** The files that came, or went to another place, since. */
export const cameSince = (was: Places, now: Places): number[] => [...now].flatMap(([id, at]) => (was.get(id) === at ? [] : [id]))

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
