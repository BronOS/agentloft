// The + menu's agents with no entry in the New tab menu: an adapter installed after the menu was made still offers its
// agent there, at the end of the Agents section with a New chip, until it is used (then it gets its own entry). An
// agent whose entries the person removed stays out (`newTabDismissed`) until an entry for it is added back.

import type { AgentInfo, MenuEntry, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { readiness } from './readiness.ts'

export function unlisted(
  entries: readonly MenuEntry[],
  agents: readonly AgentInfo[] | null,
  plugins: readonly { id: string; on: readonly string[] }[] | null,
  project: ProjectId,
  dismissed: readonly string[] = [],
): MenuEntry[] {
  const listed = agentsIn(entries)
  return (agents ?? [])
    .filter((a) => !listed.has(a.id) && !dismissed.includes(a.id))
    .filter((a) => plugins?.find((p) => p.id === a.plugin)?.on.includes(project) ?? true)
    .map((a) => ({ id: `agent-${a.id}`, label: a.label, launch: { kind: 'agent', agent: a.id }, scope: 'all', place: 'tab' }))
}

/**
 * The agent the Send popover offers to start when no agent runs: the first New tab menu entry whose agent can start
 * here, else an agent ready here with no entry yet, else the first agent entry as it is (its start says what holds it).
 */
export function firstReady(
  entries: readonly MenuEntry[],
  agents: readonly AgentInfo[] | null,
  plugins: readonly { id: string; on: readonly string[] }[] | null,
  project: ProjectId,
  dismissed: readonly string[] = [],
): MenuEntry | undefined {
  const forAgents = entries.filter((e) => e.launch.kind === 'agent')
  const on = (a: AgentInfo) => plugins?.find((p) => p.id === a.plugin)?.on.includes(project) ?? true
  const starts = (e: MenuEntry) => {
    if (e.launch.kind !== 'agent') return false
    const id = e.launch.agent
    const a = agents?.find((x) => x.id === id)
    return !!a && readiness(a, on(a)).way === 'start'
  }
  return forAgents.find(starts) ?? unlisted(entries, agents, plugins, project, dismissed).find(starts) ?? forAgents[0]
}

const agentsIn = (entries: readonly MenuEntry[]) => new Set(entries.flatMap((e) => (e.launch.kind === 'agent' ? [e.launch.agent] : [])))

/**
 * The removed agents once the menu goes from `before` to `after`: an agent whose last entry went is added, one with an
 * entry again is dropped. Null when that changes nothing.
 */
export function dismissedAfter(before: readonly MenuEntry[], after: readonly MenuEntry[], dismissed: readonly string[]): string[] | null {
  const was = agentsIn(before)
  const now = agentsIn(after)
  const gone = [...was].filter((a) => !now.has(a) && !dismissed.includes(a))
  const kept = dismissed.filter((a) => !now.has(a))
  return gone.length || kept.length !== dismissed.length ? [...kept, ...gone] : null
}
