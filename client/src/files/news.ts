// The "new" mark on tabs: a file an agent opened, in a pane or in the person's command, while its tab was not on show in
// this window (the panels have their own: panelStore.ts). The tab on show stays, and so do the keys. A mark goes once its tab was shown. What a window has seen
// of a project outlives the screen that draws it (another project, Settings); nothing of it is stored.

import { filesOf, keyOf, leafKey, panes } from '@agentloft/sdk/layout.ts'
import type { Layout, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { ClientView } from '@agentloft/sdk/view.ts'
import { currentMember, leaves } from '../main/tabs.ts'
import type { Files } from './names.ts'

/** How often an agent has opened each file it did, by the key of its pane or its command's terminal. */
export type Opens = ReadonlyMap<string, number>

export const NO_NEWS: ReadonlySet<string> = new Set()

export const opensOf = (files: Files, tabs: ReadonlyMap<number, TabInfo>): Opens =>
  new Map([
    ...[...files.values()].flatMap((f) => (f.agentOpens ? [[`f${f.id}`, f.agentOpens] as const] : [])),
    ...[...tabs.values()].flatMap((t) => (t.file?.agentOpens ? [[`t${t.terminal}`, t.file.agentOpens] as const] : [])),
  ])

/** The files an agent opened since. A daemon that restarted counts from nothing: that is no news. */
export const cameSince = (was: Opens, now: Opens): string[] => [...now].flatMap(([key, n]) => (was.get(key) === n ? [] : [key]))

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

/** The keys of what can have a mark: every open file, and every terminal that has one. */
export const markable = (files: Files, tabs: ReadonlyMap<number, TabInfo>): string[] => [...[...files.keys()].map((id) => `f${id}`), ...[...tabs.values()].flatMap((t) => (t.file ? [`t${t.terminal}`] : []))]

/** The marks after `came`: none for what is drawn, gone, or out of the tab row. The same set when nothing changed. */
export function nextNews(had: ReadonlySet<string>, came: readonly string[], there: Iterable<string>, l: Layout, drawn: ReadonlySet<string>): ReadonlySet<string> {
  const row = new Set(l.main.flatMap(leaves).map(leafKey))
  const elsewhere = new Set([...l.left, ...l.bottom, ...l.right, ...l.overlays].flatMap((d) => [...filesOf(d).map((f) => `f${f}`), ...panes(d).map((t) => `t${t}`)]))
  // One is told of before the layout that holds it.
  const next = [...there].filter((key) => (had.has(key) || came.includes(key)) && !drawn.has(key) && (row.has(key) || !elsewhere.has(key)))
  return next.length === had.size && next.every((key) => had.has(key)) ? had : new Set(next)
}
