// The + menu's agents with no entry in the New tab menu: an adapter installed after the menu was made still offers its
// agent there, at the end of the Agents section with a New chip, until it is used (then it gets its own entry).

import type { AgentInfo, MenuEntry, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { readiness } from './readiness.ts'

export function unlisted(
  entries: readonly MenuEntry[],
  agents: readonly AgentInfo[] | null,
  plugins: readonly { id: string; on: readonly string[] }[] | null,
  project: ProjectId,
): MenuEntry[] {
  const listed = new Set(entries.flatMap((e) => (e.launch.kind === 'agent' ? [e.launch.agent] : [])))
  return (agents ?? [])
    .filter((a) => !listed.has(a.id))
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
): MenuEntry | undefined {
  const forAgents = entries.filter((e) => e.launch.kind === 'agent')
  const on = (a: AgentInfo) => plugins?.find((p) => p.id === a.plugin)?.on.includes(project) ?? true
  const starts = (e: MenuEntry) => {
    if (e.launch.kind !== 'agent') return false
    const id = e.launch.agent
    const a = agents?.find((x) => x.id === id)
    return !!a && readiness(a, on(a)).way === 'start'
  }
  return forAgents.find(starts) ?? unlisted(entries, agents, plugins, project).find(starts) ?? forAgents[0]
}
