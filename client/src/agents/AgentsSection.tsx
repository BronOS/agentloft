// Settings › Agents over the session: the daemon's agents list, each agent's plugin, and what each button does in
// the project Settings was opened from. Turning an agent off there asks first, naming what it leaves behind.

import type { AgentInfo, Methods, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useState, type ReactNode } from 'react'
import { useApp, why } from '../context.ts'
import { useAgents } from '../main/agents.ts'
import { openOwn } from '../main/actions.ts'
import { navigate } from '../router.ts'
import { Status } from '../ui/kit.tsx'
import { toast } from '../ui/toast.tsx'
import { AgentsPage, type AgentRow } from './AgentsPage.tsx'
import { statusFromWire } from './status.ts'
import { TurnOffDialog, type DroppedTexts, type RunningAgent } from './TurnOffDialog.tsx'
import { inFront, isMissing } from './install/state.ts'
import { useInstall } from './install/useInstall.ts'
import { reason, useComputer } from './install/words.ts'
import { useAgentStart } from './useAgentStart.tsx'

export function AgentsSection({ from, focus }: { from: ProjectInfo | null; focus?: string }): ReactNode {
  const { session, model } = useApp()
  const agents = useAgents()
  const start = useAgentStart(from)
  const computer = useComputer() ?? { the: 'this computer', The: 'This computer', far: false }
  const [off, setOff] = useState<{ agent: AgentInfo; running: RunningAgent[]; queued: DroppedTexts[] } | null>(null)
  const project = from ?? model.projects.find((p) => p.open) ?? null
  const installs = useInstall(project)

  const call = <M extends keyof Methods>(method: M, params: Methods[M]['params']) =>
    session.call(method, params).catch((e: unknown) => {
      toast(why(e), { error: true })
      throw e
    })
  const find = (id: string) => agents?.find((a) => a.id === id)
  const pluginOf = (a: AgentInfo) => model.plugins?.find((p) => p.id === a.plugin)

  /** The agents of this one running in the project, and the texts waiting for them, with who sent each. */
  const askOff = async (a: AgentInfo) => {
    if (!project) return
    const tabs = (model.tabs[project.id] ?? []).filter((t) => t.agent?.agent === a.id && (t.state.kind === 'running' || t.state.kind === 'resuming'))
    const running = tabs.map((t) => ({ terminal: t.terminal, title: t.title, status: statusFromWire(t.agent!.status), model: t.agent!.model ?? null }))
    const queued: DroppedTexts[] = []
    for (const t of tabs.filter((x) => (x.agent?.queued ?? 0) > 0)) {
      const q = await session.call('agents.queue', { terminal: t.terminal }).catch(() => ({ queued: [] }))
      const senders = [...new Set(q.queued.map((x) => (x.from.kind === 'you' ? 'You' : x.from.kind === 'room' ? 'Its room' : x.from.name)))]
      queued.push({ title: t.title, count: t.agent!.queued, from: senders })
    }
    setOff({ agent: a, running, queued })
  }

  const rows: AgentRow[] = (agents ?? []).map((a) => {
    const p = pluginOf(a)
    return {
      id: a.id,
      label: a.label,
      mark: a.mark,
      state: a.state,
      on: !!project && !!p?.on.includes(project.id),
      version: a.version ?? null,
      note: a.note ?? null,
      models: a.models.filter((m) => m.id !== 'default').length,
      install: a.installing
        ? {
            state: a.installing.state === 'installed' ? 'running' : a.installing.state,
            after: inFront(agents)?.label ?? null,
            why: reason(a, computer, 'in its tab'),
          }
        : a.installer && isMissing(a)
          ? { state: 'missing', after: null, why: '' }
          : null,
      advice: a.advice ?? null,
      pathLine: a.pathLine ?? null,
      plugin: { id: a.plugin, version: p?.version ?? '', bundled: !p || p.source.kind === 'bundled', by: p?.author ?? null },
    }
  })

  return (
    <>
      <AgentsPage
        project={project?.name ?? ''}
        agents={rows}
        computer={computer.the}
        {...(focus ? { focus } : {})}
        acts={{
          check: (id) => void call('agents.check', { agent: id }).catch(() => {}),
          setOn: (id, on) => {
            const a = find(id)
            if (!a || !project) return
            if (on) void call('plugin.enable', { plugin: a.plugin, project: project.id, on: true }).catch(() => {})
            else void askOff(a)
          },
          approve: (id) => {
            const a = find(id)
            if (a) start.approve(a)
          },
          startToSignIn: (id) => {
            if (!project) return
            void call('terminal.open', { project: project.id, launch: { kind: 'agent', agent: id }, cols: 100, rows: 30 }).then(
              (r) =>
                // The project Settings was opened from is this window's: the tab is shown here; another project's (a
                // window with none) is shown in that project's own window in the desktop app.
                void openOwn({ project: project.id, terminal: r.terminal }, from?.id ?? null, () =>
                  navigate({ page: 'main', project: project.id, terminal: r.terminal }),
                ).catch((e: unknown) => toast(`The tab was not shown: ${why(e)}`, { error: true })),
              () => {},
            )
          },
          install: (id) => {
            const a = find(id)
            if (a) start.install(a)
          },
          again: (id) => {
            const a = find(id)
            if (a) void installs.install([a])
          },
          showInstall: (id) => {
            const a = find(id)
            if (a) installs.show(a)
          },
          showLog: (id) => {
            const a = find(id)
            if (a) navigate({ page: 'settings', section: 'plugin', sub: a.plugin })
          },
          // A plugin not approved yet has no page of its own: it waits in the Plugins list, with Review and approve.
          pluginPage: (plugin) =>
            navigate(
              agents?.some((a) => a.plugin === plugin && a.state === 'notApproved')
                ? { page: 'settings', section: 'plugins' }
                : { page: 'settings', section: 'plugin', sub: plugin },
            ),
          discover: () => navigate({ page: 'settings', section: 'plugins', sub: 'discover' }),
        }}
      />
      {off && project ? (
        <TurnOffDialog
          agent={off.agent.label}
          project={project.name}
          running={off.running}
          queued={off.queued}
          onCancel={() => setOff(null)}
          onConfirm={() => {
            const a = off.agent
            setOff(null)
            void call('plugin.enable', { plugin: a.plugin, project: project.id, on: false }).then(
              () => toast(offWords(a.label, project.name, off.running.length)),
              () => {},
            )
          }}
        />
      ) : null}
      {start.node}
    </>
  )
}

/** The Agents page's mark in the Settings list: a dot when an agent cannot start as it is, its reasons as its title. */
export function AgentsTail(): ReactNode {
  const agents = useAgents()
  // One agentloft can install is no fault while it is not there: its row offers it.
  const held = (agents ?? []).filter((a) => !a.installing && !(a.installer && isMissing(a))).filter((a) => a.state === 'notInstalled' || a.state === 'notSignedIn' || a.state === 'failed')
  if (!held.length) return null
  const words = { notInstalled: 'not installed', notSignedIn: 'not signed in', failed: 'its check failed' } as const
  const title = held.map((a) => `${a.label}: ${words[a.state as keyof typeof words]}`).join('; ')
  return (
    <span className="tail" style={{ marginLeft: 'auto' }} title={title}>
      <Status st="needs-you" label={title} />
    </span>
  )
}

/** What the toast says once an agent's plugin is off in a project. */
export function offWords(label: string, project: string, running: number): string {
  if (!running) return `${label} is off in ${project}.`
  return `${label} is off in ${project}. Its ${running} ${running === 1 ? 'agent keeps' : 'agents keep'} running.`
}
