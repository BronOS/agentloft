// The + menu's agents with no entry in the New tab menu: an adapter installed after the menu was made still offers its
// agent there, at the end of the Agents section with a New chip, until it is used (then it gets its own entry).

import type { AgentInfo, MenuEntry, ProjectId } from '@agentloft/sdk/protocol.gen.ts'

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
