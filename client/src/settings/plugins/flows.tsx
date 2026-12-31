// The dialogs of the plugin screens, one at a time: add from a folder or git, approve what was staged, update all, uninstall.
// Each screen asks for one with `open`; what is staged goes on to its approval.

import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { Suspense, useState, type ReactNode } from 'react'
import { navigate } from '../../router.ts'
import { lazyDialog } from '../../ui/lazyDialog.tsx'
import { toast } from '../../ui/toast.tsx'
import { AddFolder } from './AddFolder.tsx'
import { AddGit } from './AddGit.tsx'
import { ApproveDialog } from './Approve.tsx'
import type { PluginApi, PluginInfo, Staged } from './shapes.ts'
import { Uninstall } from './Uninstall.tsx'

const UpdateAll = lazyDialog(() => import('./UpdateAll.tsx').then((m) => m.UpdateAll))

export type Flow =
  | { kind: 'folder' }
  | { kind: 'git'; url?: string; tag?: string }
  | { kind: 'approve'; staged: Staged }
  | { kind: 'updateAll'; plugins: readonly PluginInfo[] }
  | { kind: 'uninstall'; plugin: PluginInfo }

export interface FlowEnv {
  api: PluginApi
  project: { id: ProjectId; name: string } | null
  projects: readonly { id: ProjectId }[]
}

export function useFlows(env: FlowEnv): { open: (f: Flow) => void; node: ReactNode } {
  const [flow, setFlow] = useState<Flow | null>(null)
  const close = () => setFlow(null)
  const staged = (s: Staged) => setFlow({ kind: 'approve', staged: s })
  let node: ReactNode = null
  if (flow?.kind === 'folder') node = <AddFolder api={env.api} onStaged={staged} onClose={close} />
  else if (flow?.kind === 'git') node = <AddGit api={env.api} onStaged={staged} onClose={close} {...(flow.url ? { url: flow.url } : {})} {...(flow.tag ? { tag: flow.tag } : {})} />
  else if (flow?.kind === 'approve') {
    const s = flow.staged
    node = (
      <ApproveDialog
        staged={s}
        project={env.project}
        projects={env.projects}
        api={env.api}
        onClose={close}
        onDone={(p) => {
          close()
          const on = p.on.length
          toast(
            s.installed
              ? `${p.name} updated to ${p.version}`
              : `${p.name} ${s.source.kind === 'linked' ? 'added' : 'installed'}${on ? ` and turned on in ${on === 1 && env.project ? env.project.name : `${on} projects`}` : ''}`,
          )
          navigate({ page: 'settings', section: 'plugin', sub: p.id })
        }}
      />
    )
  } else if (flow?.kind === 'updateAll') {
    node = (
      <Suspense fallback={null}>
        <UpdateAll plugins={flow.plugins} api={env.api} onClose={close} />
      </Suspense>
    )
  } else if (flow?.kind === 'uninstall') {
    const p = flow.plugin
    node = (
      <Uninstall
        plugin={p}
        api={env.api}
        onClose={close}
        onDone={(deleted) => {
          close()
          toast(`${p.name} uninstalled${deleted ? ', with its data and sign-ins' : '. Its data and sign-ins are kept'}`)
          navigate({ page: 'settings', section: 'plugins' })
        }}
      />
    )
  }
  return { open: setFlow, node }
}

/** Stages a plugin from the index or an update, and opens its approval; the daemon's refusal is a toast. */
export function stageThen(api: PluginApi, open: (f: Flow) => void, source: Parameters<PluginApi['stage']>[0], why: (e: unknown) => string): void {
  api.stage(source).then(
    (s) => open({ kind: 'approve', staged: s }),
    (e: unknown) => toast(`Can’t install: ${why(e)}`, { error: true }),
  )
}
