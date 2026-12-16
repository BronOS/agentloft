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

export interface Model {
  readonly me: PrincipalKind
  readonly projects: readonly ProjectInfo[]
  /** Each project's tabs, in the order they were opened. */
  readonly tabs: Readonly<Record<ProjectId, readonly TabInfo[]>>
  readonly settings: Settings | null
  readonly access: AccessInfo | null
  /** Folders opened recently, newest first (the owner's only). */
  readonly recent: readonly string[]
}

export function fromSnapshot(s: StateSnapshot): Model {
  const tabs: Record<ProjectId, TabInfo[]> = {}
  for (const p of s.projects) tabs[p.id] = []
  for (const t of s.tabs) (tabs[t.project] ??= []).push(t)
  return { me: s.me, projects: s.projects, tabs, settings: s.settings, access: s.access, recent: s.recent ?? [] }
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
      return { ...m, projects: m.projects.filter((x) => x.id !== c.data.project), tabs }
    }
    case 'tabs.changed':
      return { ...m, tabs: { ...m.tabs, [c.data.project]: c.data.tabs } }
    case 'terminal.changed': {
      const t = c.data
      const list = m.tabs[t.project] ?? []
      const at = list.findIndex((x) => x.terminal === t.terminal)
      return { ...m, tabs: { ...m.tabs, [t.project]: at < 0 ? [...list, t] : list.map((x, i) => (i === at ? t : x)) } }
    }
    case 'terminal.exit': {
      // The tab's own change follows; until it does, the tab is shown as exited rather than running.
      const { terminal, code } = c.data
      for (const [project, list] of Object.entries(m.tabs)) {
        const at = list.findIndex((x) => x.terminal === terminal)
        if (at < 0) continue
        if (list[at]!.state.kind !== 'running') return m
        const tab: TabInfo = { ...list[at]!, state: { kind: 'exited', code } }
        return { ...m, tabs: { ...m.tabs, [project]: list.map((x, i) => (i === at ? tab : x)) } }
      }
      return m
    }
    case 'settings.changed':
      return { ...m, settings: c.data }
    case 'access.changed':
      return { ...m, access: c.data }
    case 'terminal.size':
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
