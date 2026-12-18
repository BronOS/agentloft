// What the client knows: the daemon's snapshot, then its changes applied in order (ADR 0019). Immutable: every change
// makes a new model, so React re-renders only what changed.

import type {
  AccessInfo,
  Events,
  PrincipalKind,
  ProjectId,
  ProjectInfo,
  Settings,
  StateSnapshot,
  TabInfo,
} from '@agentloft/sdk/protocol.gen.ts'
import { terminalsOnly, type TerminalLayout as Layout } from '@agentloft/sdk/layout.ts'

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
}

export function fromSnapshot(s: StateSnapshot): Model {
  const tabs: Record<ProjectId, TabInfo[]> = {}
  for (const p of s.projects) tabs[p.id] = []
  for (const t of s.tabs) (tabs[t.project] ??= []).push(t)
  const layouts: Record<ProjectId, { rev: number; layout: Layout }> = {}
  const repaired: Record<ProjectId, number[]> = {}
  for (const l of s.layouts) {
    layouts[l.project] = { rev: l.rev, layout: terminalsOnly(l.layout) }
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
      const layouts = { ...m.layouts, [project]: { rev, layout: terminalsOnly(layout) } }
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
    // The plugins' events: drawn by the plugin pieces of the client, not this model.
    case 'plugin.changed':
    case 'plugin.removed':
    case 'plugin.host':
    case 'action.changed':
    case 'view.changed':
    case 'view.removed':
    case 'view.message':
    case 'view.askClose':
    case 'client.effect':
    case 'notice.show':
    case 'plugin.call':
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
