// An adapter plugin's page points at its agent: what the agent detected lives in Settings › Agents.

import type { AgentInfo } from '@agentloft/sdk/protocol.gen.ts'
import type { ReactNode } from 'react'
import { useAgents } from '../main/agents.ts'
import { navigate } from '../router.ts'
import { Group, Row } from '../settings/parts.tsx'

const STATE: Record<AgentInfo['state'], string> = {
  ready: 'Ready',
  notInstalled: 'Not installed',
  notSignedIn: 'Not signed in',
  notApproved: 'Not approved yet',
  failed: 'Check failed',
  checking: 'Checking…',
}

export function ItsAgent({ plugin }: { plugin: string }): ReactNode {
  const agents = useAgents()
  const mine = (agents ?? []).filter((a) => a.plugin === plugin)
  if (!mine.length) return null
  return (
    <Group title="Its agent">
      {mine.map((a) => (
        <Row key={a.id} label={a.label} help={[STATE[a.state], a.version].filter(Boolean).join(' · ')}>
          <a
            className="al-btn al-small"
            href={`/settings/agents/${encodeURIComponent(a.id)}`}
            onClick={(e) => {
              e.preventDefault()
              navigate({ page: 'settings', section: 'agents', sub: a.id })
            }}
          >
            Settings › Agents
          </a>
        </Row>
      ))}
    </Group>
  )
}
