// What the client knows: the daemon's snapshot, then its changes applied in order (ADR 0019). Immutable: every change
// makes a new model, so React re-renders only what changed.

import type {
  AccessInfo,
  ActionInfo,
  Events,
  FileInfo,
  Layout,
  PageInfo,
  RoomInfo,
  PluginInfo,
  PrincipalKind,
  ProjectId,
  ProjectInfo,
  Settings,
  StateSnapshot,
  TabInfo,
  ViewInfo,
} from '@agentloft/sdk/protocol.gen.ts'

export interface Model {
  readonly me: PrincipalKind
  readonly projects: readonly ProjectInfo[]
  /** Each project's terminals, in its layout's order. */
  readonly tabs: Readonly<Record<ProjectId, readonly TabInfo[]>>
  /** Each project's layout and the revision that holds it. */
  readonly layouts: Readonly<Record<ProjectId, { readonly rev: number; readonly layout: Layout }>>
  /** Per project, the terminals the daemon moved to a tab of their own when it read a layout it could not use
   * (as of the snapshot; told once per daemon run). */
  readonly repaired: Readonly<Record<ProjectId, readonly number[]>>
  readonly settings: Settings | null
  readonly access: AccessInfo | null
  /** Folders opened recently, newest first (the owner's only). */
  readonly recent: readonly string[]
  /** The installed plugins (null: this principal may not read them, a guest). */
  readonly plugins: readonly PluginInfo[] | null
  /** Every open placement of a plugin's view this principal may see, by placement. */
  readonly views: Readonly<Record<number, ViewInfo>>
  /** The Browser's pages, by id. */
  readonly pages: Readonly<Record<number, PageInfo>>
  /** The rooms, by id (none for a guest). */
  readonly rooms: Readonly<Record<number, RoomInfo>>
  /** The open files, by id. */
  readonly files: Readonly<Record<number, FileInfo>>
  /** The plugins' actions, with their targets' state. */
  readonly actions: readonly ActionInfo[]
}

const sameAction = (a: ActionInfo, b: { plugin: string; action: string }) => a.plugin === b.plugin && a.action === b.action

export function fromSnapshot(s: StateSnapshot): Model {
  const tabs: Record<ProjectId, TabInfo[]> = {}
  for (const p of s.projects) tabs[p.id] = []
  for (const t of s.tabs) (tabs[t.project] ??= []).push(t)
  const layouts: Record<ProjectId, { rev: number; layout: Layout }> = {}
  const repaired: Record<ProjectId, number[]> = {}
  for (const l of s.layouts) {
    layouts[l.project] = { rev: l.rev, layout: l.layout }
    if (l.repaired.length > 0) repaired[l.project] = l.repaired
  }
  return {
    me: s.me,
    projects: s.projects,
    tabs,
    layouts,
    repaired,
    settings: s.settings,
    access: s.access,
    recent: s.recent ?? [],
    plugins: s.plugins,
    views: Object.fromEntries(s.views.map((v) => [v.placement, v])),
    pages: Object.fromEntries(s.pages.map((p) => [p.id, p])),
    rooms: Object.fromEntries(s.rooms.map((r) => [r.id, r])),
    files: Object.fromEntries(s.files.map((f) => [f.id, f])),
    actions: s.actions ?? [],
  }
}

export type Change = { [T in keyof Events]: { topic: T; data: Events[T] } }[keyof Events]

export function apply(m: Model, c: Change): Model {
  switch (c.topic) {
    case 'project.changed': {
      const p = c.data
      const at = m.projects.findIndex((x) => x.id === p.id)
      const projects = at < 0 ? [...m.projects, p] : m.projects.map((x, i) => (i === at ? p : x))
      return { ...m, projects, tabs: m.tabs[p.id] ? m.tabs : { ...m.tabs, [p.id]: [] } }
    }
    case 'project.removed': {
      const { [c.data.project]: _gone, ...tabs } = m.tabs
      const { [c.data.project]: _layout, ...layouts } = m.layouts
      return { ...m, projects: m.projects.filter((x) => x.id !== c.data.project), tabs, layouts }
    }
    case 'layout.changed': {
      const { project, rev, layout, tabs } = c.data
      const layouts = { ...m.layouts, [project]: { rev, layout } }
      return { ...m, tabs: { ...m.tabs, [project]: tabs }, layouts }
    }
    case 'terminal.changed': {
      const t = c.data
      const list = m.tabs[t.project] ?? []
      const at = list.findIndex((x) => x.terminal === t.terminal)
      return { ...m, tabs: { ...m.tabs, [t.project]: at < 0 ? [...list, t] : list.map((x, i) => (i === at ? t : x)) } }
    }
    case 'settings.changed':
      return { ...m, settings: c.data }
    case 'access.changed':
      return { ...m, access: c.data }
    case 'terminal.size':
    case 'frame.event':
      return m
    case 'plugin.changed': {
      const p = c.data.plugin
      const list = m.plugins ?? []
      const at = list.findIndex((x) => x.id === p.id)
      return { ...m, plugins: at < 0 ? [...list, p] : list.map((x, i) => (i === at ? p : x)) }
    }
    case 'plugin.removed': {
      const id = c.data.plugin
      return { ...m, plugins: m.plugins?.filter((x) => x.id !== id) ?? null, actions: m.actions.filter((a) => a.plugin !== id) }
    }
    case 'action.changed': {
      const a = c.data
      const at = m.actions.findIndex((x) => sameAction(x, a))
      return { ...m, actions: at < 0 ? [...m.actions, a] : m.actions.map((x, i) => (i === at ? a : x)) }
    }
    case 'view.changed':
      return { ...m, views: { ...m.views, [c.data.view.placement]: c.data.view } }
    case 'view.removed': {
      const { [c.data.placement]: _gone, ...views } = m.views
      return { ...m, views }
    }
    case 'browser.changed':
      return { ...m, pages: { ...m.pages, [c.data.page.id]: c.data.page } }
    case 'browser.closed': {
      const { [c.data.page]: _gone, ...pages } = m.pages
      return { ...m, pages }
    }
    case 'room.changed':
      return { ...m, rooms: { ...m.rooms, [c.data.room.id]: c.data.room } }
    case 'room.deleted': {
      const { [c.data.room]: _gone, ...rooms } = m.rooms
      return { ...m, rooms }
    }
    case 'files.pane':
      return { ...m, files: { ...m.files, [c.data.file.id]: c.data.file } }
    case 'files.closed': {
      const { [c.data.file]: _gone, ...files } = m.files
      return { ...m, files }
    }
    // A backend's state, a message to one instance, a question, an effect, a notice: for the pieces that draw them,
    // not the model.
    case 'plugin.host':
    case 'view.message':
    case 'view.askClose':
    case 'view.askEnded':
    case 'trash.ask':
    case 'trash.askEnded':
    case 'client.effect':
    case 'notice.show':
    case 'plugin.call':
    // A file's new content is for the pane that shows it.
    case 'files.changed':
    // How a download goes is for whoever started it.
    case 'files.download.progress':
    case 'files.copy.progress':
    // The agents list, a send's outcome and the network settings are read where they are shown, not kept in the model.
    case 'agents.changed':
    case 'agents.outcome':
    case 'network.changed':
    // The Plugins page asks for the store of secrets itself.
    case 'secrets.changed':
      return m
  }
}

/** Every tab the model knows, project by project. */
export function allTabs(m: Model): TabInfo[] {
  return m.projects.flatMap((p) => m.tabs[p.id] ?? [])
}

export function findTab(m: Model, terminal: number): TabInfo | undefined {
  return allTabs(m).find((t) => t.terminal === terminal)
}
