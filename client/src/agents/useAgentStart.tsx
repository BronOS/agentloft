// What choosing an agent row does. A ready agent starts; a bundled one not approved yet is staged and approved in the
// same words as any plugin, then starts; one held by something only the person can fix opens the way out instead.

import type { AgentInfo, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { Suspense, useState, type ReactNode } from 'react'
import { useApp, why } from '../context.ts'
import { navigate } from '../router.ts'
import { sessionApi } from '../settings/plugins/api.ts'
import type { Staged } from '../settings/plugins/shapes.ts'
import { lazyDialog } from '../ui/lazyDialog.tsx'
import { toast } from '../ui/toast.tsx'
import type { Readiness } from './readiness.ts'

const ApproveDialog = lazyDialog(() => import('../settings/plugins/Approve.tsx').then((m) => m.ApproveDialog))

export function useAgentStart(project: ProjectInfo | null): {
  /** `ready`: the row's readiness, as it drew it. */
  choose: (agent: AgentInfo | undefined, ready: Readiness, start: () => void) => void
  /** A bundled agent not approved yet, approved from Settings › Agents: the same staging, nothing started after. */
  approve: (agent: AgentInfo) => void
  node: ReactNode
} {
  const { session, model } = useApp()
  const [approving, setApproving] = useState<{ staged: Staged; name: string; start: (() => void) | null } | null>(null)
  const api = sessionApi(session)
  const stage = (agent: AgentInfo, start: (() => void) | null) =>
    api.stage({ kind: 'bundled', id: agent.plugin }).then(
      (staged) => setApproving({ staged, name: agent.label, start }),
      (e: unknown) => toast(`Can’t ${start ? 'start' : 'approve'} ${agent.label}: ${why(e)}`, { error: true }),
    )
  const choose = (agent: AgentInfo | undefined, r: Readiness, start: () => void) => {
    if (r.way === 'start') return start()
    if (r.way === 'discover') return navigate({ page: 'settings', section: 'plugins', sub: 'discover' })
    if (r.way === 'settings' || !agent) return navigate({ page: 'settings', section: 'agents', ...(agent ? { sub: agent.id } : {}) })
    void stage(agent, start)
  }
  const approve = (agent: AgentInfo) => void stage(agent, null)
  const node = approving ? (
    <Suspense fallback={null}>
      <ApproveDialog
        staged={approving.staged}
        project={project ? { id: project.id, name: project.name } : null}
        projects={model.projects}
        api={api}
        {...(approving.start ? { firstStart: approving.name } : { approveAgent: approving.name })}
        onClose={() => setApproving(null)}
        onDone={() => {
          setApproving(null)
          toast(`${approving.name} approved: on in every project`)
          approving.start?.()
        }}
      />
    </Suspense>
  ) : null
  return { choose, approve, node }
}
