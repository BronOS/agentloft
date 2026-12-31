// Installing agents, from any of its places: the daemon runs its own fixed command, in a tab of the project; this window
// shows that tab. What runs is the daemon's to say: nothing here names a command.

import type { AgentInfo, ProjectInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useContext } from 'react'
import { useApp, why, WinContext } from '../../context.ts'
import { useAgents } from '../../main/agents.ts'
import { openOwn, refusalWords } from '../../main/actions.ts'
import { navigate } from '../../router.ts'
import { findTab } from '../../session/model.ts'
import { viewportHint } from '../../terminal/TerminalView.tsx'
import { toast } from '../../ui/toast.tsx'
import { inFront, namesOf } from './state.ts'

export function useInstall(project: ProjectInfo | null): {
  /** Whether it began: it runs, or waits for another. The person is told of either. */
  install: (agents: readonly AgentInfo[]) => Promise<boolean>
  /** Shows the tab of an install, in whichever project it is. */
  show: (agent: AgentInfo) => void
} {
  const { session, model } = useApp()
  const win = useContext(WinContext)
  const agents = useAgents()

  /** From Settings, which is not the main window: the tab opens in its project's window. */
  const go = (to: { project: string; terminal: number }) =>
    openOwn(to, project?.id ?? null, () => navigate({ page: 'main', ...to })).catch((e: unknown) => toast(`The tab was not shown: ${why(e)}`, { error: true }))

  return {
    async install(which) {
      if (!project) {
        toast('Open a project first: an installer runs in a tab.', { error: true })
        return false
      }
      const other = inFront(agents)
      try {
        const r = await session.call('agents.install', {
          project: project.id,
          agents: which.map((a) => a.id),
          cols: viewportHint.cols,
          rows: viewportHint.rows,
        })
        if (r.terminal === undefined) {
          if (other && !which.some((a) => a.id === other.id)) toast(`${namesOf(which)} ${which.length > 1 ? 'are' : 'is'} next, after ${other.label}`)
        } else {
          // Asked for by two windows, it runs once, in the project of the first: this window goes there.
          const at = findTab(model, r.terminal)?.project ?? project.id
          if (!win) await go({ project: at, terminal: r.terminal })
          else if (at === project.id) win.actions.opened(r.terminal)
          else win.actions.showTab(at, r.terminal)
        }
        return true
      } catch (e) {
        toast(`${namesOf(which)} ${which.length > 1 ? 'were' : 'was'} not installed. ${refusalWords(e)}`, { error: true })
        return false
      }
    },
    show(agent) {
      const terminal = agent.installing?.terminal
      const tab = terminal === undefined ? undefined : findTab(model, terminal)
      if (!tab) return
      if (win) win.actions.showTab(tab.project, tab.terminal)
      else void go({ project: tab.project, terminal: tab.terminal })
    },
  }
}
