// Install also approves agentloft's own plugin for each agent it installs (ADR 0082): the ordinary approval, of the stage whose
// words stand beside the button. What is approved is that stage and nothing else; in the desktop app the system's dialog
// asks for each agent after the button.

import type { AgentInfo, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useApp, why } from '../../context.ts'
import { sessionApi } from '../../settings/plugins/api.ts'
import { systemConfirm, type Confirm } from '../../settings/plugins/Approve.tsx'
import { PermList } from '../../settings/plugins/Permissions.tsx'
import type { Staged } from '../../settings/plugins/shapes.ts'
import { toast } from '../../ui/toast.tsx'
import { namesOf } from './state.ts'

/** Whether Install may approve `s` for `a`: agentloft's own plugin for that very agent, new here, with nothing in it to choose.
 * Any other is asked about in the approval's own dialog, once the program is there. */
export function isItsOwn(a: AgentInfo, s: Staged): boolean {
  return s.source.kind === 'bundled' && s.plugin.id === a.plugin && !s.installed && !s.downgrade && !s.oldData && !s.takes?.length
}

export interface Approval {
  /** Each picked agent's plugin is read: what Install approves is on the page. */
  ready: boolean
  /** Changes with what is shown, so that the button waits again (its `key`). */
  shown: string
  of: (agent: AgentInfo) => Staged | null
  /** Asks and approves, one agent after the other; the agents to install: those the person did not refuse. */
  approve: (agents: readonly AgentInfo[]) => Promise<AgentInfo[]>
}

export function useApproval(project: ProjectInfo, agents: readonly AgentInfo[], confirm: Confirm = systemConfirm): Approval {
  const { session, model } = useApp()
  const api = useMemo(() => sessionApi(session), [session])
  /** By agent; null: this Install does not approve its plugin. */
  const [stages, setStages] = useState<Readonly<Record<string, Staged | null>>>({})
  const asked = useRef(new Set<string>())
  /** The stages the daemon holds for this screen, to let go of when it closes. */
  const held = useRef(new Set<string>())
  const need = agents.filter((a) => a.state === 'notApproved')

  useEffect(() => {
    for (const a of agents) {
      if (a.state !== 'notApproved' || asked.current.has(a.id)) continue
      asked.current.add(a.id)
      const keep = (s: Staged | null) => setStages((was) => ({ ...was, [a.id]: s }))
      api.stage({ kind: 'bundled', id: a.plugin }).then(
        (s) => {
          if (!isItsOwn(a, s)) {
            void api.discard(s.stage).catch(() => {})
            return keep(null)
          }
          held.current.add(s.stage)
          keep(s)
        },
        () => keep(null),
      )
    }
  }, [api, agents])
  useEffect(() => {
    const [mine, seen] = [held.current, asked.current]
    return () => {
      for (const stage of mine) void api.discard(stage).catch(() => {})
      mine.clear()
      seen.clear()
    }
  }, [api])

  const of = (a: AgentInfo) => (a.state === 'notApproved' ? (stages[a.id] ?? null) : null)
  return {
    ready: need.every((a) => a.id in stages),
    shown: agents.map((a) => `${a.id}:${of(a)?.stage ?? ''}`).join(' '),
    of,
    async approve(which) {
      const go: AgentInfo[] = []
      // Said at the end: the next agent's dialog stands over the window, and may stand there longer than a message does.
      const refused: AgentInfo[] = []
      const failed: string[] = []
      for (const a of which) {
        const s = of(a)
        if (!s) {
          go.push(a)
          continue
        }
        const enableIn = project.id
        try {
          const approval = confirm ? await confirm({ kind: 'install', stage: s.stage, manifestHash: s.manifestHash, enableIn }) : undefined
          if (approval === null) {
            refused.push(a)
            continue
          }
          await api.approve({ stage: s.stage, enableIn, ...(approval ? { approval } : {}) })
          held.current.delete(s.stage)
        } catch (e) {
          // The stage may be the reason (it is good for a while only): the next try reads the plugin again.
          asked.current.delete(a.id)
          setStages((was) => Object.fromEntries(Object.entries(was).filter(([id]) => id !== a.id)))
          failed.push(`${a.label} was not installed: agentloft’s plugin for it was not approved. ${why(e)}`)
          continue
        }
        go.push(a)
        // On in every project, as after a first start.
        for (const p of model.projects) if (p.id !== project.id) await api.enable(a.plugin, p.id, true).catch(() => {})
      }
      if (refused.length)
        toast(`${namesOf(refused)} ${refused.length > 1 ? 'were' : 'was'} not installed: you did not allow agentloft’s plugin for ${refused.length > 1 ? 'them' : 'it'}.`, { error: true })
      for (const words of failed) toast(words, { error: true })
      return go
    },
  }
}

/** What Install approves, to read before the press: the daemon's own words. */
export function AlsoApproves({ agents, approval }: { agents: readonly AgentInfo[]; approval: Approval }): ReactNode {
  const own = agents.flatMap((a) => {
    const staged = approval.of(a)
    return staged ? [{ a, staged }] : []
  })
  if (!own.length) return null
  return (
    <details>
      <summary>Install also approves agentloft’s plugin for {namesOf(own.map((x) => x.a))}</summary>
      {own.map(({ a, staged }) => (
        <div key={a.id}>
          {own.length > 1 ? <b>{a.label}</b> : null}
          <PermList perms={staged.permissions} compact />
        </div>
      ))}
    </details>
  )
}
