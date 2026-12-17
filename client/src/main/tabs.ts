// What the main window shows of tabs: their status mark, their label, and which one a route selects.

import type { ProjectInfo, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { Model } from '../session/model.ts'
import type { StatusName } from '../ui/kit.tsx'

/** A running terminal shows its kind mark only: without agents, nothing more is known about it. */
export function tabStatus(t: TabInfo): { st: StatusName; label: string } | null {
  switch (t.state.kind) {
    case 'running':
      return null
    case 'exited':
      return { st: 'exited', label: t.state.code === null ? 'exited' : `exited with code ${t.state.code}` }
    case 'stopped':
      return { st: 'exited', label: 'stopped' }
    case 'folderMissing':
      return { st: 'exited', label: 'folder missing' }
  }
}

export function openProjects(m: Model): ProjectInfo[] {
  return m.projects.filter((p) => p.open)
}

/** The project and tab a route names, falling back to the first open project and its first tab. */
export function selection(
  m: Model,
  route: { project?: string; terminal?: number },
): { project: ProjectInfo | null; tab: TabInfo | null } {
  const open = openProjects(m)
  const project = m.projects.find((p) => p.id === route.project && p.open) ?? open[0] ?? null
  if (!project) return { project: null, tab: null }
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

export function guestSelection(m: Model, terminal: number | undefined): { project: ProjectInfo | null; tab: TabInfo | null } {
  const project = m.projects[0] ?? null
  if (!project) return { project: null, tab: null }
  const tabs = m.tabs[project.id] ?? []
  return { project, tab: tabs.find((t) => t.terminal === terminal) ?? tabs[0] ?? null }
}

/** A command tab's title: its program's name alone ('/usr/bin/git log -p' is 'git'). The arguments stay out of it,
 * since a guest sees titles and never a command's arguments. */
export function programName(argv: readonly string[]): string {
  return argv[0]?.split('/').findLast((part) => part !== '') ?? 'command'
}

/** The tab needs its person (a question, a failure): the one source of a tab's `!` and ▲. Nothing tells that yet, so
 * no tab does; components take it as an argument that defaults to this, so a test can pass its own. */
export function needsYou(tab: TabInfo): boolean {
  void tab
  return false
}
