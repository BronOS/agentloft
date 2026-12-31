// What the main window shows of tabs: their status mark, their label, and which one a route selects.

import { filesOf, keyOf, leafKey, pagesOf, panes } from '@agentloft/sdk/layout.ts'
import type { AskBeforeClose, Item, Layout, Leaf, ProjectInfo, Settings, TabInfo, Top, ViewInfo } from '@agentloft/sdk/protocol.gen.ts'
import { pageName, type Pages } from '../browser/names.ts'
import { roomName, type Rooms } from '../rooms/names.ts'
import { fileName, type Files } from '../files/names.ts'
import type { ClientView } from '@agentloft/sdk/view.ts'
import type { Model } from '../session/model.ts'
import { STATUS_WORDS, statusFromWire } from '../agents/status.ts'
import type { StatusName } from '../ui/kit.tsx'

/** A running shell or command shows its kind mark only; an agent shows what it is doing, as the daemon says. An ended
 * terminal says how it ended, whatever ran in it. */
export function tabStatus(t: TabInfo): { st: StatusName; label: string } | null {
  switch (t.state.kind) {
    case 'running':
    case 'resuming': {
      if (t.install) return { st: 'busy', label: 'installing' }
      if (!t.agent) return null
      const st = statusFromWire(t.agent.status)
      return { st, label: t.agent.why === 'resuming' ? 'resuming' : STATUS_WORDS[st] }
    }
    case 'exited':
      return { st: 'exited', label: t.state.code === null ? 'exited' : `exited with code ${t.state.code}` }
    case 'stopped':
      return { st: 'exited', label: 'stopped' }
    case 'folderMissing':
      return { st: 'exited', label: 'folder missing' }
  }
}

/** Whether a tab is running something closing would stop: an agent busy, starting or needing the person, or a command
 * still running. An idle shell, and an agent waiting at its prompt, are not. */
export function runningSomething(t: TabInfo): boolean {
  if (t.state.kind !== 'running' && t.state.kind !== 'resuming') return false
  if (t.agent) return t.agent.status === 'busy' || t.agent.status === 'starting' || t.agent.status === 'needsYou'
  return t.kind === 'command'
}

/** Whether only the daemon can say if closing this tab stops something: a plain shell looks the same at its prompt and
 * while it runs a long job (`terminal.foreground`). */
export const mayRunUnseen = (t: TabInfo): boolean => t.kind === 'shell' && !t.agent && t.state.kind === 'running'

/** When closing one tab asks first here: the project's own value, else the setting (by default, when it is running
 * something). */
export function askValue(project: ProjectInfo | null, settings: Settings | null): AskBeforeClose {
  return project?.askBeforeClose ?? settings?.askBeforeClose ?? 'whenRunning'
}

/** Whether closing this one terminal tab asks first. */
export function asksBeforeClose(t: TabInfo, project: ProjectInfo | null, settings: Settings | null): boolean {
  switch (askValue(project, settings)) {
    case 'never':
      return false
    case 'always':
      return true
    case 'whenRunning':
    default:
      return runningSomething(t)
  }
}

/** A tab no guest is ever shown, whatever the project shares: a file in a terminal program, an installer's, and an agent's
 * whose run shows a sign-in. The daemon's rule (`TabInfo::private`); the window only says so. */
export const ownersAlone = (t: TabInfo): boolean => !!t.file || !!t.install || !!t.signIn

export function openProjects(m: Model): ProjectInfo[] {
  return m.projects.filter((p) => p.open)
}

/** The project and tab a route names, falling back to the first open project and its first tab. */
export function selection(
  m: Model,
  route: { project?: string; terminal?: number; view?: number; web?: number; room?: number; file?: number },
): { project: ProjectInfo | null; tab: TabInfo | null } {
  const open = openProjects(m)
  const project = m.projects.find((p) => p.id === route.project && p.open) ?? open[0] ?? null
  if (!project) return { project: null, tab: null }
  // A file, a page, a room or a plugin view on show: no terminal is.
  if (route.file !== undefined && m.files[route.file]?.project === project.id) return { project, tab: null }
  if (route.room !== undefined && m.rooms[route.room]?.project === project.id) return { project, tab: null }
  if (route.web !== undefined && m.pages[route.web]?.project === project.id) return { project, tab: null }
  if (route.view !== undefined && m.views[route.view]?.project === project.id) return { project, tab: null }
  const tabs = m.tabs[project.id] ?? []
  const tab = tabs.find((t) => t.terminal === route.terminal) ?? tabs[0] ?? null
  return { project, tab }
}

export function initials(name: string): string {
  return [...name.trim()].slice(0, 2).join('').toUpperCase() || '?'
}

/** The last folder name of a path, with `~` for the home folder shown as is. */
export function shortPath(folder: string | null): string {
  if (!folder) return ''
  return folder.replace(/^\/(Users|home)\/[^/]+/, '~')
}

export function guestSelection(m: Model, terminal: number | undefined, view?: number, web?: number, file?: number): { project: ProjectInfo | null; tab: TabInfo | null } {
  const project = m.projects[0] ?? null
  if (!project) return { project: null, tab: null }
  // By the layout: a guest hears of a page or a file only there, and in its first picture of the project.
  if (file !== undefined && m.layouts[project.id]?.layout.main.some((t) => filesOf(t).includes(file))) return { project, tab: null }
  if (web !== undefined && m.layouts[project.id]?.layout.main.some((t) => pagesOf(t).includes(web))) return { project, tab: null }
  if (view !== undefined && m.views[view] !== undefined) return { project, tab: null }
  const tabs = m.tabs[project.id] ?? []
  return { project, tab: tabs.find((t) => t.terminal === terminal) ?? tabs[0] ?? null }
}

/** The tab needs its person: its agent asks something. The one source of a tab's `!` and ▲; components take it as an
 * argument that defaults to this, so a test can pass its own. */
export function needsYou(tab: TabInfo): boolean {
  return tab.agent?.status === 'needsYou' && (tab.state.kind === 'running' || tab.state.kind === 'resuming')
}

/**
 * A terminal's name wherever the window shows it. The daemon's title already is the person's name for it, else the
 * program's latest title, else the default; the opener's frame title counts only where nobody named it, which the
 * window cannot tell apart, so the daemon's title wins.
 */
export function label(tab: TabInfo): string {
  return tab.title
}

/** The plugin views a window knows, by placement. */
export type Views = ReadonlyMap<number, ViewInfo>

/** A plugin view's name in core's chrome: its title, after the plugin that made it. */
export function viewName(v: ViewInfo | undefined, placement: number): string {
  return v ? v.title || v.pluginName : `View ${placement}`
}

/** A pane's, split's or group's name: its own, else a group's first member's, else a split's panes joined. */
export function itemName(i: Top | Item, tabs: ReadonlyMap<number, TabInfo>, views: Views, pages: Pages, rooms: Rooms, files: Files): string {
  if (i.kind === 'pane') {
    const t = tabs.get(i.terminal)
    return t ? label(t) : `Terminal ${i.terminal}`
  }
  if (i.kind === 'view') return viewName(views.get(i.placement), i.placement)
  if (i.kind === 'page') return pageName(pages.get(i.page), i.page)
  if (i.kind === 'room') return roomName(rooms.get(i.room))
  if (i.kind === 'file') return fileName(files.get(i.file))
  if (i.name) return i.name
  if (i.kind === 'group') return i.members[0] ? itemName(i.members[0], tabs, views, pages, rooms, files) : 'Group'
  return leaves(i)
    .map((l) => itemName(leafItem(l), tabs, views, pages, rooms, files))
    .join(' + ')
}

/** A terminal's pane, a view's place or a page's, as a layout item. */
export const leafItem = (l: Leaf): Item =>
  typeof l === 'number' ? { kind: 'pane', terminal: l } : 'view' in l ? { kind: 'view', placement: l.view } : 'page' in l ? { kind: 'page', page: l.page } : 'room' in l ? { kind: 'room', room: l.room } : { kind: 'file', file: l.file }

/** A tab or member that is one pane, not several: a terminal's, a view's, a page's, a room's or a file's. */
export type Lone = Exclude<Item, { kind: 'split' }>
export const isLone = (i: Top | Item): i is Lone => i.kind !== 'split' && i.kind !== 'group'

/** The leaf of a lone pane. */
export const leafOf = (i: Lone): Leaf => (i.kind === 'pane' ? i.terminal : i.kind === 'view' ? { view: i.placement } : i.kind === 'page' ? { page: i.page } : i.kind === 'room' ? { room: i.room } : { file: i.file })

/** The terminals' panes and views' places of a tab or member, in order (depth first). */
export function leaves(i: Top | Item): Leaf[] {
  if (isLone(i)) return [leafOf(i)]
  return (i.kind === 'split' ? i.children : i.members).flatMap(leaves)
}

/** The member a group or split is on in this view: a group's shown one, a split's member holding the chosen pane. */
export function currentMember(top: Top, view: Pick<ClientView, 'shown' | 'focused'>): Item | null {
  if (isLone(top)) return null
  if (top.kind === 'group') return top.members.find((m) => keyOf(m) === view.shown[top.id]) ?? top.members[0] ?? null
  const all = leaves(top)
  const pane = view.focused !== null && all.includes(view.focused) ? view.focused : all[0]
  return pane === undefined ? null : leafItem(pane)
}

export interface RowItem {
  key: string
  kind: 'tab' | 'view' | 'page' | 'room' | 'file' | 'split' | 'group'
  text: string
  /** " · dev-1": a group showing another member than its first. */
  also?: string
  /** A group's members, a split's panes; 1 for a plain tab. */
  count: number
  /** The names of the terminals out of sight that need the person. */
  needs: string[]
}

/** One tab of the tab row as the window draws it: its name, how many it holds, and who out of sight needs the person. */
export function rowItem(
  top: Top,
  w: { tabs: ReadonlyMap<number, TabInfo>; views: Views; pages: Pages; rooms: Rooms; files: Files; view: Pick<ClientView, 'selected' | 'shown' | 'focused'> },
  needs: (tab: TabInfo) => boolean = needsYou,
): RowItem {
  const key = keyOf(top)
  const text = itemName(top, w.tabs, w.views, w.pages, w.rooms, w.files)
  if (top.kind === 'view' || top.kind === 'page' || top.kind === 'room' || top.kind === 'file') return { key, kind: top.kind, text, count: 1, needs: [] }
  const named = (ts: number[]) => ts.flatMap((t) => w.tabs.get(t) ?? []).filter(needs).map(label)
  if (top.kind === 'pane') return { key, kind: 'tab', text, count: 1, needs: [] }
  if (top.kind === 'split') {
    const all = panes(top)
    // A split on show has every pane in sight; one behind another tab has none.
    return { key, kind: 'split', text, count: leaves(top).length, needs: w.view.selected === key ? [] : named(all) }
  }
  const cur = currentMember(top, w.view)
  const first = top.members[0]
  const also = cur && first && keyOf(cur) !== keyOf(first) ? ` · ${itemName(cur, w.tabs, w.views, w.pages, w.rooms, w.files)}` : undefined
  const hidden = top.members.filter((m) => m !== cur).flatMap((m) => panes(m))
  return { key, kind: 'group', text, ...(also ? { also } : {}), count: top.members.length, needs: named(hidden) }
}

/** The pane a tab or member draws first in this view: down through the members it shows. */
export function drawnPane(t: Top | Item, shown: Readonly<Record<string, string>>): Leaf {
  if (isLone(t)) return leafOf(t)
  const kids: Item[] = t.kind === 'group' ? t.members : t.children
  return drawnPane(kids.find((c) => keyOf(c) === shown[t.id]) ?? kids[0]!, shown)
}

/** The pane a tab is about: the chosen one when it is in the tab, else the one it draws first. */
export function focusedPane(t: Top, view: Pick<ClientView, 'shown' | 'focused'>): Leaf {
  return view.focused !== null && panes(t).includes(view.focused) ? view.focused : drawnPane(t, view.shown)
}

/** The latest of `came` (keys, the latest first) that `among` holds. */
export function latest(came: readonly string[], among: readonly Leaf[]): Leaf | null {
  for (const key of came) {
    const leaf = among.find((l) => leafKey(l) === key)
    if (leaf !== undefined) return leaf
  }
  return null
}

/**
 * What takes a pane's place when it goes, in layout `l` as it was: the one the person was on before it (`came`, the latest
 * first), in its own group first. With none of those left: in a group or split, its next member, else the previous one; a
 * plain tab, the next tab, else the previous. Null when nothing is left, or it was not in the tab row.
 */
export function successorOf(l: Layout, gone: Leaf, shown: Readonly<Record<string, string>>, came: readonly string[] = []): Leaf | null {
  const key = leafKey(gone)
  const holds = (t: Top | Item) => leaves(t).some((x) => leafKey(x) === key)
  const at = l.main.findIndex(holds)
  const top = l.main[at]
  if (!top) return null
  if (top.kind === 'group' || top.kind === 'split') {
    const kids: Item[] = top.kind === 'group' ? top.members : leaves(top).map(leafItem)
    const i = kids.findIndex(holds)
    const self = kids[i]!
    // A member that is a split keeps its other panes.
    const rest = leaves(self).filter((p) => leafKey(p) !== key)
    if (rest.length) return rest[0]!
    const back = latest(came, kids.filter((k) => k !== self).flatMap(leaves))
    if (back !== null) return back
    const next = kids[i + 1] ?? kids[i - 1]
    if (next) return drawnPane(next, shown)
  }
  const back = latest(came, l.main.filter((t) => t !== top).flatMap(leaves))
  if (back !== null) return back
  const next = l.main[at + 1] ?? l.main[at - 1]
  return next ? drawnPane(next, shown) : null
}
